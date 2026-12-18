import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  assertTuningInput,
  type JudgeTrial,
  type MismatchField,
  prioritizeMismatches,
  renderJudgeMarkdown,
  scriptArgs,
  splitManifestSchema,
  summarizeJudge,
} from '@proofgate/eval';
import { documentTypeSchema } from '@proofgate/schema';
import { PrismaPg } from '@prisma/adapter-pg';
import { config } from 'dotenv';
import { z } from 'zod';
import { envSchema } from '../src/config/env';
import { classifyJudgment } from '../src/confidence/judge-signal';
import { PrismaClient } from '../src/generated/prisma/client';
import { BudgetExceededError } from '../src/llm/budget-guard';
import type { BudgetSource } from '../src/llm/claude-llm.provider';
import { createClaudeProvider } from '../src/llm/claude-provider.factory';
import { roundUsd } from '../src/llm/cost';
import { callValidated } from '../src/llm/llm-call';
import { type LlmCallRecord, type LlmCallStore, PrismaLlmCallStore } from '../src/llm/llm-call-ledger';
import { loadLlmConfig } from '../src/llm/llm-config';
import { judgeOutputSchema } from '../src/llm/prompts/judge.v1';

// 실모델 기준선에서 두 회차가 어긋난 필드만 대형 모델 판정 경로로 다시 판독해 신호의 효과를 실측 (SPEC 6.7, 7.5)
// 파이프라인을 다시 돌리지 않고 저장된 분석(.analysis.json)의 불일치 필드와 렌더 PNG를 씀
// 실제 API 비용이 들므로 pnpm run check와 CI에는 넣지 않음, 개발용 분할만 허용
// 예: pnpm --filter api judge:real -- --report packages/eval/out/eval/<실모델 리포트>.json --dry-run
//     pnpm --filter api judge:real -- --report <같은 리포트> --docs

config({ path: ['../../.env', '.env'], quiet: true });

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    report: { type: 'string' },
    limit: { type: 'string', default: '0.5' },
    // 사고 토큰을 포함한 출력 토큰 참고 가정, 실측 전이라 최악 추정과 함께 보여 줌
    'assume-output': { type: 'string', default: '300' },
    'dry-run': { type: 'boolean', default: false },
    docs: { type: 'boolean', default: false },
  },
});

const REPO_ROOT = resolve(__dirname, '../../..');
const EVAL_OUT = join(REPO_ROOT, 'packages/eval/out');
const RENDER_DIR = join(EVAL_OUT, 'render');
const DATASETS_DIR = join(REPO_ROOT, 'packages/eval/datasets');
const LIMIT_USD = z.coerce.number().positive().max(2).parse(values.limit);
const ASSUME_OUTPUT = z.coerce.number().int().positive().parse(values['assume-output']);

const reportSchema = z.object({
  meta: z.object({ mode: z.literal('real'), generatedAt: z.string(), dataset: z.object({ version: z.string(), split: z.literal('dev') }) }),
});

const mismatchSchema = z.object({
  setId: z.string(),
  level: z.int().min(1).max(3),
  docId: z.string(),
  documentType: documentTypeSchema,
  field: z.string(),
  expected: z.unknown(),
  run1: z.unknown(),
  run2: z.unknown(),
  run1Correct: z.boolean(),
  run2Correct: z.boolean(),
});
const analysisSchema = z.object({ mismatches: z.array(mismatchSchema) });

// 이번 실행 비용을 따로 세는 기록소, 실제 기록은 llm_calls에 그대로 남김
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

function usd(value: number): string {
  return `$${roundUsd(value).toFixed(6)}`;
}

function gitCommit(): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

// 리포트와 분석 부록을 읽고 개발용 분할인지 확인, 불일치 필드를 우선순위 순서로 돌려줌
async function loadTargets(reportPath: string): Promise<{ targets: MismatchField[]; source: string }> {
  const path = [reportPath, join(REPO_ROOT, reportPath)].find((candidate) => existsSync(candidate));
  if (path === undefined) throw new Error(`리포트 없음: ${reportPath}`);
  const report = reportSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  const analysisPath = path.replace(/(\.recomputed)?\.json$/, '.analysis.json');
  if (!existsSync(analysisPath)) throw new Error(`분석 부록 없음: ${analysisPath}`);
  const { mismatches } = analysisSchema.parse(JSON.parse(await readFile(analysisPath, 'utf8')));
  const split = splitManifestSchema.parse(JSON.parse(await readFile(join(DATASETS_DIR, `${report.meta.dataset.version}.json`), 'utf8')));
  // 홀드아웃 세트가 하나라도 있으면 실행하지 않음 (SPEC 6.8)
  assertTuningInput(mismatches, split);
  return { targets: prioritizeMismatches(mismatches), source: `${analysisPath.replace(`${REPO_ROOT}\\`, '').replace(`${REPO_ROOT}/`, '')} (실행 ${report.meta.generatedAt})` };
}

async function pngOf(target: MismatchField): Promise<Uint8Array> {
  const path = join(RENDER_DIR, target.setId, `${target.documentType}-L${target.level}.png`);
  if (!existsSync(path)) throw new Error(`렌더 파일 없음: ${path}`);
  return readFile(path);
}

// 저장한 파일에 API 키 문자열과 sk-ant 접두어가 없는지 확인, 키 값은 출력하지 않음
async function checkKeyExposure(paths: readonly string[]): Promise<void> {
  const key = process.env.ANTHROPIC_API_KEY ?? '';
  let hits = 0;
  for (const path of paths) {
    const text = await readFile(path, 'utf8');
    if ((key !== '' && text.includes(key)) || text.includes('sk-ant')) hits += 1;
  }
  console.log(`키 노출 검사: 파일 ${paths.length}개, 키 또는 접두어 포함 ${hits}개`);
  if (hits > 0) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (values.report === undefined) throw new Error('--report <실모델 eval:run 리포트 .json> 필요');
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log('ANTHROPIC_API_KEY가 설정되어 있지 않아 실행하지 않습니다. 저장소 루트 .env에 키를 두고 다시 실행합니다.');
    return;
  }
  const env = envSchema.parse({ ...process.env, MOCK_LLM: 'false' });
  console.log('ANTHROPIC_API_KEY: 설정됨');
  const { targets, source } = await loadTargets(values.report);

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
  try {
    const tally = new RunTallyStore(new PrismaLlmCallStore(prisma));
    const runBudget: BudgetSource = { name: '판정 검증 한도 (--limit)', capUsd: LIMIT_USD, spentUsd: () => Promise.resolve(tally.costUsd) };
    const provider = createClaudeProvider(env, tally, [runBudget]);
    const llmConfig = loadLlmConfig(env.LLM_CONFIG_PATH, { small: env.LLM_MODEL_SMALL, large: env.LLM_MODEL_LARGE });
    const outputPrice = llmConfig.models.large.pricing.outputPerMTok / 1e6;
    const maxTokens = llmConfig.requests.judge.maxTokens;

    // 실행 전 필드별 추정: 최악은 출력 max_tokens 전부, 참고는 출력 가정 토큰 (SPEC 7.4 판정 비용)
    const inputs = await Promise.all(targets.map(async (target) => ({ target, bytes: await pngOf(target) })));
    let assumedSum = 0;
    let worstSum = 0;
    let fitAssumed = 0;
    let fitWorst = 0;
    const rows = [];
    for (const { target, bytes } of inputs) {
      const cost = await provider.estimateJudgeCostUsd({ fileHash: '', bytes, mimeType: 'image/png' }, target.documentType, target.field);
      const assumed = cost.worst - (maxTokens - ASSUME_OUTPUT) * outputPrice;
      assumedSum += assumed;
      worstSum += cost.worst;
      if (assumedSum <= LIMIT_USD) fitAssumed += 1;
      if (worstSum <= LIMIT_USD) fitWorst += 1;
      rows.push({ 대상: `${target.setId} L${target.level} ${target.documentType}.${target.field}`, 참고추정: usd(assumed), 최악: usd(cost.worst), 참고누적: usd(assumedSum) });
    }
    const monthSpent = await tally.monthToDateCostUsd(new Date());
    console.log(`\n판정 모델 ${provider.judgeModel}, 프롬프트 ${provider.promptVersions.judge}, 입력 ${source}`);
    console.table(rows);
    console.table([
      { 항목: '판정 후보 필드', 값: String(targets.length) },
      { 항목: `참고 추정 합계 (출력 ${ASSUME_OUTPUT}토큰 가정, 1시도)`, 값: `${usd(assumedSum)}, 한도 안 ${fitAssumed}필드` },
      { 항목: `최악 추정 합계 (출력 ${maxTokens}토큰, 1시도)`, 값: `${usd(worstSum)}, 한도 안 ${fitWorst}필드` },
      { 항목: '판정 검증 한도 (--limit)', 값: usd(LIMIT_USD) },
      { 항목: '이번 달 누적 (llm_calls)', 값: usd(monthSpent) },
      { 항목: '월 상한 LLM_MONTHLY_BUDGET_USD', 값: usd(env.LLM_MONTHLY_BUDGET_USD) },
    ]);
    console.log('우선순위 순서로 판정하며, 이번 실행 누적 실비와 다음 호출 추정(최악) 합이 한도를 넘으면 그 자리에서 멈춥니다.');
    if (values['dry-run']) return;

    const trials: JudgeTrial[] = [];
    let stopped: string | null = null;
    for (const { target, bytes } of inputs) {
      const before = tally.calls.length;
      try {
        const output = await callValidated(
          (context) => provider.judgeField({ fileHash: '', bytes, mimeType: 'image/png' }, target.documentType, target.field, { ...context, documentId: null, candidates: [] }),
          judgeOutputSchema(target.documentType, target.field),
        );
        const value = output.ok ? output.value.value : null;
        const calls = tally.calls.slice(before);
        const outcome = classifyJudgment(target.run1, target.run2, { field: target.field, ok: output.ok, value, attempts: output.attempts });
        if (outcome === 'PENDING') throw new Error('판정 결과 누락');
        trials.push({
          ...target,
          ok: output.ok,
          value,
          attempts: output.attempts,
          outcome,
          costUsd: roundUsd(calls.reduce((sum, call) => sum + call.costUsd, 0)),
          latencyMs: calls.reduce((sum, call) => sum + call.latencyMs, 0),
          outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
        });
        console.log(`${target.setId} L${target.level} ${target.documentType}.${target.field}: ${outcome}, 누적 ${usd(tally.costUsd)}`);
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          stopped = `${trials.length}필드 판정 후 한도 도달: ${error.message}`;
          break;
        }
        throw error;
      }
    }

    const summary = summarizeJudge(trials);
    const meta = {
      model: provider.judgeModel,
      promptVersion: provider.promptVersions.judge,
      generatedAt: new Date().toISOString(),
      gitCommit: gitCommit(),
      source,
      candidates: targets.length,
      limitUsd: LIMIT_USD,
      stopped,
    };
    const markdown = renderJudgeMarkdown(meta, summary, trials);
    const dir = join(EVAL_OUT, 'judge');
    await mkdir(dir, { recursive: true });
    const base = join(dir, `${meta.generatedAt.replace(/[:.]/g, '-')}-judge-real`);
    const written = [`${base}.json`, `${base}.md`];
    await writeFile(`${base}.json`, `${JSON.stringify({ meta, summary, trials }, null, 2)}\n`);
    await writeFile(`${base}.md`, markdown);
    if (values.docs) {
      const docsPath = join(REPO_ROOT, 'docs/eval/judge-real.md');
      await writeFile(docsPath, markdown);
      written.push(docsPath);
    }
    console.log(`\n${markdown}`);
    console.log(`저장: ${written.join(', ')}`);
    console.log(`이번 실행 실비 ${usd(tally.costUsd)} (호출 ${tally.calls.length}건), 이번 달 누적 ${usd(await tally.monthToDateCostUsd(new Date()))}`);
    await checkKeyExposure(written);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
