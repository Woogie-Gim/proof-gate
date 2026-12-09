import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { claimSetLabelSchema } from '@proofgate/eval';
import { documentSchemas, type DocumentType, documentTypeSchema, type ExtractedDocument } from '@proofgate/schema';
import { PrismaPg } from '@prisma/adapter-pg';
import { config } from 'dotenv';
import { z } from 'zod';
import { envSchema } from '../src/config/env';
import { PrismaClient } from '../src/generated/prisma/client';
import { BudgetExceededError } from '../src/llm/budget-guard';
import type { BudgetSource } from '../src/llm/claude-llm.provider';
import { createClaudeProvider } from '../src/llm/claude-provider.factory';
import { roundUsd } from '../src/llm/cost';
import { callValidated } from '../src/llm/llm-call';
import { type LlmCallRecord, type LlmCallStore, PrismaLlmCallStore } from '../src/llm/llm-call-ledger';
import type { LlmInput } from '../src/llm/llm.types';

// 실모델 소규모 수동 평가, seed 42 렌더 서류 몇 건을 Claude 제공자로 분류, 2회 추출해 정답 라벨과 비교
// 실제 API 비용이 들므로 pnpm run check와 CI에는 넣지 않고 ANTHROPIC_API_KEY가 있을 때만 실행
// 예: pnpm --filter api eval:real -- --sets set-0001 --levels 1,2

config({ path: ['../../.env', '.env'], quiet: true });

const { values } = parseArgs({
  options: {
    sets: { type: 'string', default: 'set-0001' },
    levels: { type: 'string', default: '1,2' },
  },
});

const REPO_ROOT = resolve(__dirname, '../../..');
const EVAL_OUT = join(REPO_ROOT, 'packages/eval/out');
const RENDER_DIR = join(EVAL_OUT, 'render');
// 문서 1건 최대 호출 수: 분류 2시도 + 추출 2회차 x 2시도 (API 오류 재시도는 응답이 없어 비용 0)
const MAX_CALLS_PER_DOC = { classify: 2, extract: 4 };

interface EvalDoc {
  docId: string;
  setId: string;
  level: number;
  type: DocumentType;
  label: ExtractedDocument;
  input: LlmInput;
}

interface DocResult {
  doc: EvalDoc;
  predictedType: DocumentType | null;
  run1: ExtractedDocument | null;
  run2: ExtractedDocument | null;
  fieldMatches: { field: string; expected: unknown; actual: unknown; ok: boolean }[];
  latencyMs: number;
}

// 평가 1회 비용을 따로 세는 기록소, 실제 기록은 llm_calls에 그대로 남김
class RunTallyStore implements LlmCallStore {
  readonly calls: LlmCallRecord[] = [];
  constructor(private readonly inner: LlmCallStore) {}

  async record(call: LlmCallRecord): Promise<void> {
    this.calls.push(call);
    await this.inner.record(call);
  }

  monthToDateCostUsd(now: Date): Promise<number> {
    return this.inner.monthToDateCostUsd(now);
  }

  get costUsd(): number {
    return roundUsd(this.calls.reduce((sum, call) => sum + call.costUsd, 0));
  }
}

function printSetupGuide(): void {
  console.log(`ANTHROPIC_API_KEY가 설정되어 있지 않아 실모델 평가를 실행하지 않습니다.

설정 방법
1. Claude Console(https://platform.claude.com)에서 API 키를 발급합니다.
2. 저장소 루트 .env에 ANTHROPIC_API_KEY=<발급한 키> 를 추가합니다. .env는 gitignore 대상이며 키를 커밋하지 않습니다.
3. 로컬 인프라(docker compose up -d)와 렌더 결과(pnpm --filter eval render -- --seed 42 --limit 1)를 준비합니다.
4. pnpm --filter api eval:real 을 다시 실행합니다. 실행 전에 예상 최대 비용을 먼저 보여 줍니다.

비용 상한: LLM_MONTHLY_BUDGET_USD(월, 기본 5), EVAL_RUN_BUDGET_USD(평가 1회, 기본 0.3)
MOCK_LLM 값과 무관하게 이 스크립트는 Claude 제공자를 직접 만듭니다.`);
}

const manifestSchema = z.object({ files: z.array(z.object({ docId: z.string(), type: documentTypeSchema, png: z.string() })) });

async function loadDocs(): Promise<EvalDoc[]> {
  const manifestPath = join(RENDER_DIR, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error('렌더 결과 없음, pnpm --filter eval render -- --seed 42 --limit 1 먼저 실행');
  }
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  const setIds = values.sets.split(',').map((id) => id.trim());
  const levels = values.levels.split(',').map(Number);
  const docs: EvalDoc[] = [];
  for (const setId of setIds) {
    const label = claimSetLabelSchema.parse(JSON.parse(await readFile(join(EVAL_OUT, 'labels', `${setId}.json`), 'utf8')));
    for (const level of levels) {
      for (const labeled of label.documents) {
        const png = `${setId}/${labeled.fields.type}-L${level}.png`;
        if (!manifest.files.some((file) => file.png === png)) {
          throw new Error(`렌더 파일 없음: ${png}`);
        }
        const bytes = await readFile(join(RENDER_DIR, png));
        docs.push({
          docId: labeled.docId,
          setId,
          level,
          type: labeled.fields.type,
          label: labeled.fields,
          input: { fileHash: '', bytes, mimeType: 'image/png' },
        });
      }
    }
  }
  return docs;
}

// 필드 비교, 문자열은 앞뒤 공백을 무시하고 배열(items)은 깊게 비교
function sameValue(expected: unknown, actual: unknown): boolean {
  if (typeof expected === 'string' && typeof actual === 'string') {
    return expected.trim() === actual.trim();
  }
  return isDeepStrictEqual(expected, actual);
}

function compareFields(label: ExtractedDocument, actual: ExtractedDocument | null): DocResult['fieldMatches'] {
  return Object.entries(label)
    .filter(([field]) => field !== 'type')
    .map(([field, expected]) => {
      const value: unknown = actual !== null && actual.type === label.type ? (actual as Record<string, unknown>)[field] : undefined;
      return { field, expected, actual: value ?? null, ok: sameValue(expected, value) };
    });
}

function pct(ok: number, total: number): string {
  return total === 0 ? '-' : `${((ok / total) * 100).toFixed(1)}% (${ok}/${total})`;
}

function usd(value: number): string {
  return `$${roundUsd(value).toFixed(6)}`;
}

async function evaluateDoc(provider: ReturnType<typeof createClaudeProvider>, doc: EvalDoc): Promise<DocResult> {
  const started = performance.now();
  const classified = await callValidated((context) => provider.classify(doc.input, { ...context, documentId: null }), documentTypeSchema);
  const predictedType = classified.ok ? classified.value : null;
  const runs: (ExtractedDocument | null)[] = [];
  if (predictedType !== null) {
    for (const runNo of [1, 2]) {
      const output = await callValidated(
        (context) => provider.extract(doc.input, predictedType, runNo, { ...context, documentId: null }),
        documentSchemas[predictedType],
      );
      runs.push(output.ok ? output.value : null);
    }
  }
  const [run1 = null, run2 = null] = runs;
  return { doc, predictedType, run1, run2, fieldMatches: compareFields(doc.label, run1 ?? run2), latencyMs: Math.round(performance.now() - started) };
}

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    printSetupGuide();
    return;
  }
  const env = envSchema.parse(process.env);
  console.log('ANTHROPIC_API_KEY: 설정됨');

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
  try {
    const docs = await loadDocs();
    const tally = new RunTallyStore(new PrismaLlmCallStore(prisma));
    const runBudget: BudgetSource = { name: 'EVAL_RUN_BUDGET_USD', capUsd: env.EVAL_RUN_BUDGET_USD, spentUsd: () => Promise.resolve(tally.costUsd) };
    const provider = createClaudeProvider(env, tally, [runBudget]);

    // 실행 전 예상 최대 비용, 모든 시도가 형식 위반으로 재시도되고 max_tokens를 다 쓴다고 가정
    const estimates = await Promise.all(
      docs.map(async (doc) => {
        const classify = await provider.estimateMaxCostUsd(doc.input, 'CLASSIFY');
        const extract = await provider.estimateMaxCostUsd(doc.input, 'EXTRACT', doc.type);
        return { doc: doc.docId, level: `L${doc.level}`, maxCalls: MAX_CALLS_PER_DOC.classify + MAX_CALLS_PER_DOC.extract, maxCost: classify * MAX_CALLS_PER_DOC.classify + extract * MAX_CALLS_PER_DOC.extract };
      }),
    );
    const estimateTotal = roundUsd(estimates.reduce((sum, row) => sum + row.maxCost, 0));
    const monthSpent = await tally.monthToDateCostUsd(new Date());
    const limit = Math.min(env.EVAL_RUN_BUDGET_USD, env.LLM_MONTHLY_BUDGET_USD - monthSpent);

    console.log(`\n모델 ${provider.model}, 프롬프트 ${provider.promptVersions.classify} / ${provider.promptVersions.extract}, 이미지 긴 변 ${env.LLM_IMAGE_MAX_EDGE}px`);
    console.log(`대상 ${docs.length}건 (세트 ${values.sets}, 단계 L${values.levels.split(',').join(', L')})`);
    console.table(estimates.map((row) => ({ ...row, maxCost: usd(row.maxCost) })));
    console.table([
      { 항목: '예상 최대 비용', 값: usd(estimateTotal) },
      { 항목: '평가 1회 상한 EVAL_RUN_BUDGET_USD', 값: usd(env.EVAL_RUN_BUDGET_USD) },
      { 항목: '이번 달 누적 (llm_calls)', 값: usd(monthSpent) },
      { 항목: '월 상한 LLM_MONTHLY_BUDGET_USD', 값: usd(env.LLM_MONTHLY_BUDGET_USD) },
      { 항목: '이번 실행 허용 한도', 값: usd(limit) },
    ]);
    if (estimateTotal > limit) {
      console.log(`예상 최대 비용 ${usd(estimateTotal)}이 허용 한도 ${usd(limit)}를 넘어 실행하지 않습니다. --sets, --levels로 대상을 줄이거나 상한을 조정하세요.`);
      process.exitCode = 1;
      return;
    }

    const results: DocResult[] = [];
    let stopped: string | null = null;
    for (const doc of docs) {
      try {
        const result = await evaluateDoc(provider, doc);
        results.push(result);
        const correct = result.fieldMatches.filter((match) => match.ok).length;
        console.log(`${doc.docId} L${doc.level}: 분류 ${result.predictedType ?? '실패'}, 필드 ${correct}/${result.fieldMatches.length}, ${result.latencyMs}ms`);
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          stopped = error.message;
          break;
        }
        throw error;
      }
    }
    if (stopped !== null) {
      console.log(`\n상한에 닿아 중단: ${stopped}`);
    }
    await report(results, tally, estimateTotal);
  } finally {
    await prisma.$disconnect();
  }
}

async function report(results: DocResult[], tally: RunTallyStore, estimateTotal: number): Promise<void> {
  const fields = results.flatMap((result) => result.fieldMatches.map((match) => ({ ...match, result })));
  console.log('\n[정확도]');
  console.table([
    { 구분: '분류', 정확도: pct(results.filter((r) => r.predictedType === r.doc.type).length, results.length) },
    { 구분: '필드 (1회차, 정답 라벨 일치)', 정확도: pct(fields.filter((f) => f.ok).length, fields.length) },
    { 구분: '두 회차 일치 문서', 정확도: pct(results.filter((r) => r.run1 !== null && isDeepStrictEqual(r.run1, r.run2)).length, results.length) },
    { 구분: 'null 필드', 정확도: `${fields.filter((f) => f.actual === null).length}건` },
  ]);

  console.log('[문서 유형별]');
  const types = [...new Set(results.map((r) => r.doc.type))];
  console.table(types.map((type) => {
    const ofType = results.filter((r) => r.doc.type === type);
    const typeFields = ofType.flatMap((r) => r.fieldMatches);
    return { 유형: type, 문서: ofType.length, 분류: pct(ofType.filter((r) => r.predictedType === type).length, ofType.length), 필드: pct(typeFields.filter((f) => f.ok).length, typeFields.length) };
  }));

  console.log('[열화 단계별]');
  const levels = [...new Set(results.map((r) => r.doc.level))];
  console.table(levels.map((level) => {
    const ofLevel = results.filter((r) => r.doc.level === level);
    const levelFields = ofLevel.flatMap((r) => r.fieldMatches);
    return { 단계: `L${level}`, 문서: ofLevel.length, 분류: pct(ofLevel.filter((r) => r.predictedType === r.doc.type).length, ofLevel.length), 필드: pct(levelFields.filter((f) => f.ok).length, levelFields.length) };
  }));

  const misses = fields.filter((f) => !f.ok);
  if (misses.length > 0) {
    console.log('[틀린 필드]');
    console.table(misses.map((f) => ({ 문서: `${f.result.doc.docId} L${f.result.doc.level}`, 필드: f.field, 정답: JSON.stringify(f.expected), 추출: JSON.stringify(f.actual) })));
  }

  const calls = tally.calls;
  const latencies = calls.map((call) => call.latencyMs);
  const docLatencies = results.map((r) => r.latencyMs);
  console.log('[호출과 비용]');
  console.table([
    { 항목: '호출 수 (성공/전체)', 값: `${calls.filter((c) => c.success).length}/${calls.length}` },
    { 항목: '분류 / 추출 호출', 값: `${calls.filter((c) => c.step === 'CLASSIFY').length} / ${calls.filter((c) => c.step === 'EXTRACT').length}` },
    { 항목: '입력 토큰 합계', 값: String(calls.reduce((sum, c) => sum + c.inputTokens, 0)) },
    { 항목: '출력 토큰 합계', 값: String(calls.reduce((sum, c) => sum + c.outputTokens, 0)) },
    { 항목: '비용 합계 (실비)', 값: usd(tally.costUsd) },
    { 항목: '예상 최대 비용', 값: usd(estimateTotal) },
    { 항목: '문서당 비용', 값: results.length === 0 ? '-' : usd(tally.costUsd / results.length) },
    { 항목: '호출 지연 평균 / 최대 (ms)', 값: latencies.length === 0 ? '-' : `${Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)} / ${Math.max(...latencies)}` },
    { 항목: '문서당 처리 시간 평균 / 최대 (ms, 분류 + 추출 2회)', 값: docLatencies.length === 0 ? '-' : `${Math.round(docLatencies.reduce((a, b) => a + b, 0) / docLatencies.length)} / ${Math.max(...docLatencies)}` },
  ]);
  await saveSummary(results, tally, estimateTotal);
}

// 결과 요약을 packages/eval/out/eval-real에 저장 (커밋하지 않음)
async function saveSummary(results: DocResult[], tally: RunTallyStore, estimateTotal: number): Promise<void> {
  const dir = join(EVAL_OUT, 'eval-real');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const summary = {
    sets: values.sets,
    levels: values.levels,
    estimateMaxUsd: estimateTotal,
    costUsd: tally.costUsd,
    calls: tally.calls,
    documents: results.map((r) => ({ docId: r.doc.docId, level: r.doc.level, type: r.doc.type, predictedType: r.predictedType, run1: r.run1, run2: r.run2, fieldMatches: r.fieldMatches, latencyMs: r.latencyMs })),
  };
  await writeFile(path, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`요약 저장: ${path}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
