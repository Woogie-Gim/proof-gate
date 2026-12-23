import { type ChildProcess, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import {
  analyzeRealRun,
  assertInSplit,
  assertSampleForRun,
  buildReport,
  type ClaimSetLabel,
  computeMetrics,
  type EvalCase,
  type EvalDocument,
  type ConfidenceMeta,
  type EvalReport,
  HOLDOUT_WARNING,
  mergeCases,
  parseEvalCases,
  pendingSetsByLevel,
  renderMarkdown,
  type RealAnalysis,
  renderAnalysisMarkdown,
  type ReportMeta,
  reportTitle,
  resumeMismatches,
  type SampleManifest,
  sampleManifestSchema,
  scriptArgs,
  selectSplit,
  type SplitManifest,
  splitNameSchema,
} from '@proofgate/eval';
import { documentTypeSchema } from '@proofgate/schema';
import { config } from 'dotenv';
import { z } from 'zod';
import { loadConfidenceConfig } from '../src/confidence/confidence-config';
import { CONFIDENCE_PRESETS, confidencePreset } from '../src/confidence/confidence-presets';
import { type Env, envSchema } from '../src/config/env';
import { createClaudeProvider } from '../src/llm/claude-provider.factory';
import { roundUsd } from '../src/llm/cost';
import { assertNoRealCalls, splitRunCalls } from '../src/llm/run-calls';
import {
  describeRates,
  INJECTION_PROFILES,
  INJECTION_RATE,
  type InjectionConfig,
  type InjectionProfile,
  injectionProfile,
  NO_INJECTION,
  planInjections,
} from '../src/llm/error-injection';
import { mergeSteps, readSucceededSteps, seedSteps, type StoredStep, storedStepsSchema } from '../src/pipeline/step-cache';
import { PrismaLlmCallStore } from '../src/llm/llm-call-ledger';
import { loadLlmConfig } from '../src/llm/llm-config';
import type { MockFixtureIndex } from '../src/llm/mock-fixtures';
import { MockLlmProvider } from '../src/llm/mock-llm.provider';
import type { StepModel } from '../src/pipeline/content-key';
import { CONFIDENCE_THRESHOLD_KEY } from '../src/pipeline/pipeline.service';
import {
  EVAL_OUT,
  type FlowContext,
  REPO_ROOT,
  type SetInput,
  adoptedExtract,
  assertBuilt,
  budgetBlocked,
  FINAL_STATUSES,
  closeFlowContext,
  collect,
  createFlowContext,
  estimateRunCost,
  loadSetFiles,
  loadSplitManifest,
  readDatasetManifest,
  printEstimate,
  readLabel,
  readRenderedSetIds,
  resetPipeline,
  sleep,
  startProcess,
  upload,
  usd,
  waitForApi,
  waitForFinal,
} from './flow-support';

// 평가 실행, 렌더 PNG를 파이프라인에 올려 최종 분기와 채택 값을 모으고 SPEC 6.5 지표 리포트 저장
// 로컬 Postgres, Redis, SeaweedFS와 렌더 결과가 필요하고 파이프라인 테이블을 비우므로 pnpm run check와 CI에는 넣지 않음
// 예: pnpm --filter api eval:run -- --docs
//     pnpm --filter api eval:run -- --stress --docs
//     pnpm --filter api eval:run -- --injection uniform --skip-none   (이전 균등 0.03 비교, SPEC 7.3)
//     pnpm --filter api eval:run -- --skip-none --confidence A --docs   (비교용 구성, 기본 C, SPEC 7.5)
//     pnpm --filter api eval:run -- --split holdout --docs   (최종 리포트 전용, SPEC 6.8)
//     pnpm --filter api eval:run -- --mode real --levels 1 --per-scenario 1 --limit 2 --dry-run
//     pnpm --filter api eval:run -- --mode real --levels 1,2,3 --sample <표본 매니페스트> --fit-budget --dry-run   (SPEC 6.6 실모델 표본)

config({ path: ['../../.env', '.env'], quiet: true });

const { values } = parseArgs({
  args: scriptArgs(),
  options: {
    mode: { type: 'string', default: 'mock' },
    split: { type: 'string', default: 'dev' },
    levels: { type: 'string' },
    sets: { type: 'string' },
    'per-scenario': { type: 'string' },
    limit: { type: 'string' },
    injection: { type: 'string', default: 'realistic' },
    rate: { type: 'string', default: String(INJECTION_RATE.uniform) },
    stress: { type: 'boolean', default: false },
    'skip-none': { type: 'boolean', default: false },
    // 신뢰도 구성 A, B, C (SPEC 6.6, 7.5), 기본 C
    confidence: { type: 'string', default: 'C' },
    // 이전 옵션, 주면 --confidence 안내 후 중단
    judge: { type: 'string' },
    'judge-error-rate': { type: 'string', default: '0.1' },
    seed: { type: 'string', default: '42' },
    port: { type: 'string', default: '3103' },
    timeout: { type: 'string', default: '600' },
    docs: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    sample: { type: 'string' },
    'fit-budget': { type: 'boolean', default: false },
    resume: { type: 'string' },
    // 모의 전용, 분기가 끝난 claim이 이 수에 닿으면 중단 (이어 실행 재현)
    'abort-after': { type: 'string' },
  },
});

const MODE = z.enum(['mock', 'real']).parse(values.mode);
const SPLIT = splitNameSchema.parse(values.split);
const LEVELS = z.array(z.coerce.number().int().min(1).max(3)).min(1).parse((values.levels ?? (MODE === 'mock' ? '1,2,3' : '1')).split(','));
// 실모델 기본 대상은 작게, 표본 매니페스트를 주면 표본 전체가 기본
const SMALL_REAL_DEFAULT = MODE === 'real' && values.sample === undefined;
const PER_SCENARIO = values['per-scenario'] === undefined ? (SMALL_REAL_DEFAULT ? 1 : undefined) : z.coerce.number().int().positive().parse(values['per-scenario']);
const LIMIT = values.limit === undefined ? (SMALL_REAL_DEFAULT ? 2 : undefined) : z.coerce.number().int().positive().parse(values.limit);
const FIT_BUDGET = values['fit-budget'];
if (FIT_BUDGET && MODE !== 'real') throw new Error('--fit-budget은 실모델 모드 전용');
const ABORT_AFTER = values['abort-after'] === undefined ? null : z.coerce.number().int().positive().parse(values['abort-after']);
if (ABORT_AFTER !== null && MODE !== 'mock') throw new Error('--abort-after는 모의 모드 전용');
if (values.judge !== undefined) throw new Error('--judge는 없어졌음, --confidence A(판정 끔) 또는 B, C(판정 켬, 기본 C) 사용');
const PRESET = z.enum(CONFIDENCE_PRESETS).parse(values.confidence.toUpperCase());
// A는 판정 끔, B와 C는 모의와 실모델 모두 판정 켬
const JUDGE = PRESET !== 'A';
const JUDGE_ERROR_RATE = z.coerce.number().min(0).max(1).parse(values['judge-error-rate']);
// 기본 C는 접미사 없음, 비교용 A와 B는 리포트 파일 이름에 구성 표시
const PRESET_SUFFIX = PRESET === 'C' ? '' : `-${PRESET.toLowerCase()}`;
const PORT = Number(values.port);
const TIMEOUT_MS = Number(values.timeout) * 1000;
const DRAIN_MS = 60_000;
const FIXTURES_PATH = join(EVAL_OUT, 'mock-fixtures.json');
const routeSchema = z.enum(['AUTO_APPROVED', 'NEEDS_REVIEW']);

interface EvalRun {
  key: 'none' | 'injected' | 'uniform' | 'stress' | 'real';
  // 모의 주입 프로필 이름, 주입 없음과 실모델은 null
  profile: InjectionProfile | null;
  name: string;
  // 모의 모드 주입 설정, 실모델은 null
  injection: InjectionConfig | null;
  childEnv: NodeJS.ProcessEnv;
}

interface Selection {
  labels: ClaimSetLabel[];
  // R-03 원 세트처럼 먼저 올리지만 지표에서 빼는 세트
  auxiliary: Set<string>;
}

function printSetupGuide(): void {
  console.log(`ANTHROPIC_API_KEY가 설정되어 있지 않아 실모델 평가를 실행하지 않습니다.

1. 저장소 루트 .env에 ANTHROPIC_API_KEY=<발급한 키> 를 추가합니다. .env는 gitignore 대상이며 키를 커밋하지 않습니다.
2. pnpm --filter api eval:run -- --mode real --dry-run 으로 예상 최대 비용을 먼저 확인합니다.
비용 상한: LLM_MONTHLY_BUDGET_USD(월), EVAL_RUN_BUDGET_USD(이번 실행 상한)`);
}

// 표본 매니페스트를 읽고 현재 분할과 같은 평가셋 버전인지, 모두 개발용인지 확인 (SPEC 6.6)
async function loadSample(splitManifest: SplitManifest): Promise<SampleManifest | null> {
  if (values.sample === undefined) return null;
  const path = [values.sample, join(REPO_ROOT, values.sample)].find((candidate) => existsSync(candidate));
  if (path === undefined) throw new Error(`표본 매니페스트 없음: ${values.sample}`);
  const sample = sampleManifestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  assertSampleForRun(sample, splitManifest, SPLIT);
  return sample;
}

interface PreviousRun {
  path: string;
  meta: ReportMeta;
  cases: EvalCase[];
  steps: StoredStep[];
}

// 이어 실행할 이전 리포트와 claim 원자료, meta는 원 실행 기록을 그대로 씀 (SPEC 6.6 이어 실행)
async function loadPrevious(): Promise<PreviousRun | null> {
  if (values.resume === undefined) return null;
  const path = [values.resume, join(REPO_ROOT, values.resume)].find((candidate) => existsSync(candidate));
  if (path === undefined || !path.endsWith('.json')) throw new Error(`이전 리포트 없음: ${values.resume}`);
  const casesPath = path.replace(/(\.recomputed)?\.json$/, '.cases.json');
  if (!existsSync(casesPath)) throw new Error(`이전 claim 원자료 없음: ${casesPath}`);
  const stored = z.object({ meta: z.looseObject({ mode: z.literal(MODE), generatedAt: z.string() }) }).parse(JSON.parse(await readFile(path, 'utf8')));
  const stepsPath = casesPath.replace(/\.cases\.json$/, '.steps.json');
  const steps = existsSync(stepsPath) ? storedStepsSchema.parse(JSON.parse(await readFile(stepsPath, 'utf8'))) : [];
  return { path, meta: stored.meta as unknown as ReportMeta, cases: parseEvalCases(JSON.parse(await readFile(casesPath, 'utf8'))), steps };
}

// 분할 안에서 표본 또는 --sets, --per-scenario, 그리고 --limit 순으로 대상 세트를 우선순위 순서대로 고름
function pickSets(all: ClaimSetLabel[], splitManifest: SplitManifest, sample: SampleManifest | null): ClaimSetLabel[] {
  if (values.sets !== undefined) {
    assertInSplit(values.sets.split(',').map((id) => id.trim()), splitManifest, SPLIT);
  }
  let picked = all;
  if (sample !== null) {
    const byId = new Map(all.map((label) => [label.setId, label]));
    const missing = sample.sets.filter((set) => !byId.has(set.setId)).map((set) => set.setId);
    if (missing.length > 0) throw new Error(`렌더 결과에 없는 표본 세트: ${missing.join(', ')}`);
    picked = sample.sets.flatMap((set) => byId.get(set.setId) ?? []);
  } else if (values.sets !== undefined) {
    const requested = values.sets.split(',').map((id) => id.trim());
    const unknown = requested.filter((id) => !all.some((label) => label.setId === id));
    if (unknown.length > 0) throw new Error(`렌더 결과에 없는 세트: ${unknown.join(', ')}`);
    picked = all.filter((label) => requested.includes(label.setId));
  } else if (PER_SCENARIO !== undefined) {
    const counts = new Map<string, number>();
    picked = all.filter((label) => {
      const count = counts.get(label.scenario) ?? 0;
      counts.set(label.scenario, count + 1);
      return count < PER_SCENARIO;
    });
  }
  if (LIMIT !== undefined) picked = picked.slice(0, LIMIT);
  return picked;
}

// 고른 세트에 R-03 원 세트를 보조로 추가, 원 세트는 분할에서 같은 쪽이므로 분할 안에서 찾음
function withAuxiliary(picked: ClaimSetLabel[], all: ClaimSetLabel[]): Selection {
  const auxiliary = new Set<string>();
  const labels = [...picked];
  for (const label of picked) {
    const original = all.find((candidate) => candidate.setId === label.expected.duplicateOf);
    if (original !== undefined && !labels.includes(original)) {
      labels.push(original);
      auxiliary.add(original.setId);
    }
  }
  labels.sort((a, b) => a.setId.localeCompare(b.setId));
  return { labels, auxiliary };
}

// 같은 포트를 다음 단계에서 다시 쓰므로 종료까지 대기
async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    child.once('exit', () => done());
    child.kill();
  });
}

interface LevelResult {
  cases: EvalCase[];
  // 성공한 모델 단계 결과, 이어 실행에서 재사용
  steps: StoredStep[];
  // 비용 한도나 시간 초과로 멈췄으면 그 사유
  aborted: string | null;
  // 이 단계가 올린 전 문서(보조 세트 포함), 실비 집계 범위
  documentIds: string[];
}

// 실모델 분석용 문서 기록: 두 회차 결과와 모델 호출
async function documentDetail(ctx: FlowContext, documentIds: string[], extract: Awaited<ReturnType<typeof adoptedExtract>>): Promise<Pick<EvalDocument, 'runs' | 'calls'>> {
  const calls = await ctx.prisma.llmCall.findMany({ where: { documentId: { in: documentIds } }, orderBy: { createdAt: 'asc' } });
  return {
    runs: (extract?.runs ?? []).map((r) => (r.ok ? { ok: true, fields: r.fields, attempts: r.attempts } : { ok: false, fields: null, attempts: r.attempts })),
    calls: calls.map((call) => ({
      step: call.step,
      success: call.success,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      costUsd: Number(call.costUsd.toString()),
      latencyMs: call.latencyMs,
    })),
  };
}

// 이전 실행의 단계 결과를 재사용한 문서는 그 결과를 만든 문서의 호출도 함께 조회
async function callSources(ctx: FlowContext, documentId: string, seeded: ReadonlySet<string>): Promise<string[]> {
  const logs = await ctx.prisma.auditLog.findMany({ where: { documentId, action: 'STEP_REUSED' }, select: { result: true } });
  const sources = logs.flatMap((log) => z.object({ sourceDocumentId: z.string() }).safeParse(log.result).data?.sourceDocumentId ?? []);
  return [documentId, ...new Set(sources.filter((id) => seeded.has(id)))];
}

// 새 잡을 막고 진행 중인 호출이 기록될 때까지 기다린 뒤 종료, 남은 잡은 다른 워커가 받지 않게 비움
async function stopEarly(ctx: FlowContext, processes: ChildProcess[]): Promise<void> {
  await ctx.queue.pause();
  const deadline = Date.now() + DRAIN_MS;
  while ((await ctx.queue.getActiveCount()) > 0 && Date.now() < deadline) await sleep(200);
  for (const child of processes) await stopProcess(child);
  await ctx.queue.obliterate({ force: true });
}

// 한 단계 실행: 초기화, 기동, R-03 외 세트와 R-03 세트 순서로 업로드, 분기 대기, 결과 수집
// 비용 한도 차단이나 시간 초과면 대기를 멈추고 분기까지 끝난 claim만 모음
async function runLevel(ctx: FlowContext, run: EvalRun, sets: SetInput[], stepModel: StepModel, judgeModel: StepModel | undefined, auxiliary: Set<string>, cached: readonly StoredStep[], finishedBefore: number): Promise<LevelResult> {
  await resetPipeline(ctx);
  await seedSteps(ctx.prisma, cached);
  const seeded = new Set(cached.map((step) => step.documentId));
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(PORT), ...run.childEnv };
  const api = startProcess('main.js', env);
  const worker = startProcess('worker.js', env);
  try {
    await waitForApi(ctx);
    const started = Date.now();
    const claimIdOf = new Map<SetInput, string>();
    const abortCheck = async () => {
      if (ABORT_AFTER === null) return MODE === 'real' ? budgetBlocked(ctx) : null;
      const claims = await ctx.prisma.claim.findMany({ where: { documents: { some: {}, every: { status: { in: [...FINAL_STATUSES] } } } }, select: { id: true } });
      return finishedBefore + claims.length >= ABORT_AFTER ? `--abort-after ${ABORT_AFTER}` : null;
    };
    let aborted: string | null = null;
    for (const phase of [sets.filter((set) => set.label.scenario !== 'R-03'), sets.filter((set) => set.label.scenario === 'R-03')]) {
      const ids: string[] = [];
      for (const set of phase) {
        const claimId = await upload(ctx, set);
        claimIdOf.set(set, claimId);
        ids.push(claimId);
      }
      aborted = await waitForFinal(ctx, ids, TIMEOUT_MS, abortCheck).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
      if (aborted !== null) {
        await stopEarly(ctx, [api, worker]);
        break;
      }
    }
    const level = sets[0]?.level ?? 0;
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
      aborted === null
        ? `  L${level}: ${sets.length}세트, 문서 ${sets.reduce((sum, set) => sum + set.files.length, 0)}건 분기 완료 (${elapsed}s)`
        : `  L${level}: 중단 (${elapsed}s), 분기까지 끝난 claim만 집계: ${aborted}`,
    );

    const cases: EvalCase[] = [];
    for (const set of sets.filter((s) => !auxiliary.has(s.label.setId))) {
      const claimId = claimIdOf.get(set);
      if (claimId === undefined) continue;
      const outcome = await collect(ctx, set, claimId);
      // 중단된 단계에서는 모든 문서가 분기된 claim만 남김
      if (!outcome.documents.every((doc) => (FINAL_STATUSES as readonly string[]).includes(doc.status))) continue;
      const documents: EvalDocument[] = [];
      for (const doc of outcome.documents) {
        const predictedType = documentTypeSchema.safeParse(doc.type).data ?? null;
        const extract = predictedType === null ? null : await adoptedExtract(ctx, doc.fileHash, stepModel, judgeModel);
        documents.push({
          docId: doc.docId,
          predictedType,
          fields: extract?.fields ?? null,
          reasons: doc.reasons,
          injected: run.injection === null ? [] : planInjections(run.injection, doc.fileHash, set.level),
          ...(MODE === 'real' ? await documentDetail(ctx, await callSources(ctx, doc.documentId, seeded), extract) : {}),
        });
      }
      const span = await ctx.prisma.document.aggregate({ where: { claimId }, _min: { createdAt: true }, _max: { updatedAt: true } });
      const durationMs = span._min.createdAt !== null && span._max.updatedAt !== null ? span._max.updatedAt.getTime() - span._min.createdAt.getTime() : undefined;
      cases.push({ setId: set.label.setId, level: set.level, label: set.label, route: routeSchema.parse(outcome.status), documents, ...(durationMs === undefined ? {} : { durationMs }) });
    }
    // 단계 시작 때 테이블을 비우므로 남은 문서는 모두 이 단계의 것
    const documentIds = (await ctx.prisma.document.findMany({ select: { id: true } })).map((doc) => doc.id);
    const steps = await readSucceededSteps(ctx.prisma);
    if (cached.length > 0) console.log(`  L${level}: 이전 단계 결과 ${cached.length}건 재사용 가능, 새로 실행한 모델 단계 ${mergeSteps(cached, steps).length - cached.length}건`);
    return { cases, steps, aborted, documentIds };
  } finally {
    await stopProcess(api);
    await stopProcess(worker);
  }
}

const DOCS_EVAL_DIR = 'docs/eval';

function gitCommit(): string | null {
  try {
    const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    // 추적 중인 파일의 변경만 확인, --docs가 쓰는 docs/eval 리포트와 미추적 파일은 재현에 영향 없음
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no', '--', '.', `:(exclude)${DOCS_EVAL_DIR}`], { cwd: REPO_ROOT, encoding: 'utf8' });
    const dirty = status.trim() !== '';
    return dirty ? `${head} (커밋 안 된 변경 있음)` : head;
  } catch {
    return null;
  }
}

async function confidenceThreshold(ctx: FlowContext, env: Env): Promise<number> {
  const setting = await ctx.prisma.setting.findUnique({ where: { key: CONFIDENCE_THRESHOLD_KEY } });
  return z.number().safeParse(setting?.value).data ?? env.CONFIDENCE_THRESHOLD_DEFAULT;
}

// 리포트 저장, 실모델은 분석 부록을 붙이고 저장한 파일 경로를 돌려줌
async function saveReport(report: EvalReport, run: EvalRun, cases: readonly EvalCase[], analysis: RealAnalysis | null, steps: readonly StoredStep[] | null): Promise<string[]> {
  const markdown = analysis === null ? renderMarkdown(report) : `${renderMarkdown(report)}\n${renderAnalysisMarkdown(analysis)}`;
  const dir = join(EVAL_OUT, 'eval');
  await mkdir(dir, { recursive: true });
  const base = join(dir, `${report.meta.generatedAt.replace(/[:.]/g, '-')}-${MODE}-${SPLIT}-${run.key}${PRESET_SUFFIX}`);
  const written = [`${base}.json`, `${base}.md`, `${base}.cases.json`];
  await writeFile(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(`${base}.md`, markdown);
  // 부분 집합 재계산용 claim 단위 원자료
  await writeFile(`${base}.cases.json`, `${JSON.stringify(cases)}\n`);
  if (steps !== null) {
    await writeFile(`${base}.steps.json`, `${JSON.stringify(steps)}\n`);
    written.push(`${base}.steps.json`);
  }
  if (analysis !== null) {
    await writeFile(`${base}.analysis.json`, `${JSON.stringify(analysis, null, 2)}\n`);
    written.push(`${base}.analysis.json`);
  }
  console.log(`  리포트 저장: ${base}.json, .md${analysis === null ? '' : ', .analysis.json'}`);
  if (values.docs) {
    const docsDir = join(REPO_ROOT, DOCS_EVAL_DIR);
    await mkdir(docsDir, { recursive: true });
    const docsPath = join(docsDir, `${SPLIT === 'holdout' ? 'holdout-' : ''}${MODE}-${run.key}${PRESET_SUFFIX}.md`);
    await writeFile(docsPath, markdown);
    written.push(docsPath);
    console.log(`  커밋용 요약: ${docsPath}`);
  }
  return written;
}

// 저장한 파일에 API 키 문자열과 sk-ant 접두어가 없는지 확인, 키 값은 출력하지 않음
async function checkKeyExposure(paths: readonly string[]): Promise<void> {
  const key = process.env.ANTHROPIC_API_KEY ?? '';
  let keyHits = 0;
  let prefixHits = 0;
  for (const path of paths) {
    const text = await readFile(path, 'utf8');
    if (key !== '' && text.includes(key)) keyHits += 1;
    if (text.includes('sk-ant')) prefixHits += 1;
  }
  console.log(`  키 노출 검사: 파일 ${paths.length}개, 키 문자열 포함 ${keyHits}개, 키 접두어 포함 ${prefixHits}개`);
  if (keyHits + prefixHits > 0) process.exitCode = 1;
}

function injectionMeta(run: EvalRun): ReportMeta['injection'] {
  const active = run.injection !== null && run.injection !== NO_INJECTION ? run.injection : null;
  return { name: run.name, seed: active?.seed ?? null, rates: active === null ? {} : describeRates(active) };
}

function percentile(sorted: readonly number[], p: number): number {
  return sorted.length === 0 ? 0 : (sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0);
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

function printSummary(report: EvalReport): void {
  const columns = [{ label: '전체', ...report.metrics.overall }, ...report.metrics.byLevel.map((l) => ({ label: `L${l.level}`, ...l }))];
  console.table(Object.fromEntries(columns.map((c) => [c.label, {
    claim: c.claims.claims,
    자동처리율: c.claims.autoProcessing.display,
    오류탐지율: c.claims.errorDetection.display,
    오탐률: c.claims.falsePositive.display,
    자동승인오류율: c.claims.autoApproveError.display,
    필드정확도: c.fields.accuracy.display,
  }])));
}

async function main(): Promise<void> {
  // 실행 시작 시점의 코드 상태, 앞선 실행이 쓴 리포트가 뒤 실행의 판정에 섞이지 않게 한 번만 확인
  const commit = gitCommit();
  if (MODE === 'real' && !process.env.ANTHROPIC_API_KEY) {
    printSetupGuide();
    return;
  }
  assertBuilt();
  const env = envSchema.parse({ ...process.env, MOCK_LLM: MODE === 'real' ? 'false' : 'true' });
  const manifest = await readDatasetManifest();
  const splitManifest = await loadSplitManifest(manifest);

  const ctx = createFlowContext(PORT, 'eval:run');
  try {
    const allLabels = await Promise.all((await readRenderedSetIds()).map(readLabel));
    const sample = await loadSample(splitManifest);
    const inSplit = selectSplit(allLabels, splitManifest, SPLIT);
    const previous = await loadPrevious();
    let picked = pickSets(inSplit, splitManifest, sample);
    let resumeNote: string | null = null;
    if (previous !== null) {
      // 이전 실행에 고른 단계가 모두 있는 세트는 다시 올리지 않아 모델을 다시 부르지 않음
      const pending = new Set([...pendingSetsByLevel(previous.cases, picked.map((label) => label.setId), LEVELS).values()].flat());
      picked = picked.filter((label) => pending.has(label.setId));
      resumeNote = `이어 실행: ${previous.meta.generatedAt} 실행(커밋 ${previous.meta.gitCommit ?? '알 수 없음'})의 claim ${previous.cases.length}건을 재사용하고 남은 claim만 실행, 저장된 모델 단계 결과 ${previous.steps.length}건은 다시 호출하지 않음`;
      console.log(resumeNote);
      if (picked.length === 0) throw new Error('이어 실행할 세트가 없음');
    }
    // 단계마다 끝나지 않은 세트와 그 R-03 원 세트
    const planLevels = (targets: ClaimSetLabel[]): Map<number, Selection> => {
      const pending = pendingSetsByLevel(previous?.cases ?? [], targets.map((label) => label.setId), LEVELS);
      return new Map([...pending].map(([level, ids]) => [level, withAuxiliary(targets.filter((label) => ids.includes(label.setId)), inSplit)]));
    };
    const setsWithPrevious = (targets: ClaimSetLabel[]) => new Set([...targets, ...(previous?.cases ?? [])].map(({ setId }) => setId)).size;
    let plan = planLevels(picked);
    if (picked.length === 0) throw new Error(`${SPLIT} 분할에 렌더된 세트가 없음`);
    const splitTotal = splitManifest.sets.filter((set) => set.split === SPLIT).length;
    if (inSplit.length < splitTotal) console.log(`주의: ${SPLIT} 분할 ${splitTotal}세트 중 ${inSplit.length}세트만 렌더됨`);
    const loadLevels = async (levels: Map<number, Selection>) => {
      const byLevel = new Map<number, SetInput[]>();
      for (const [level, { labels }] of levels) byLevel.set(level, await Promise.all(labels.map((label) => loadSetFiles(label, level))));
      return byLevel;
    };
    let setsByLevel = await loadLevels(plan);
    let allSets = [...setsByLevel.values()].flat();
    let sampleMeta: ReportMeta['sample'];
    const fitNotes: string[] = [];
    console.log(`평가셋 ${splitManifest.version}, 분할 ${SPLIT === 'holdout' ? '홀드아웃' : '개발용'}${sample === null ? '' : `, 표본 ${sample.name}`}`);
    if (SPLIT === 'holdout') console.log(HOLDOUT_WARNING);
    console.log(`모드 ${MODE}, 단계별 세트 ${[...plan].map(([level, { labels, auxiliary }]) => `L${level} ${labels.length - auxiliary.size} (+보조 ${auxiliary.size})`).join(', ')}`);

    let runs: EvalRun[];
    let stepModel: StepModel;
    let judgeModel: StepModel | undefined;
    let model: ReportMeta['model'];
    let estimateMaxUsd: number | null = null;
    // 워커와 같은 설정 파일과 구성으로 계산한 설정 버전, 판정 모델은 아래에서 정함
    const configVersion = confidencePreset(loadConfidenceConfig(env.CONFIDENCE_CONFIG_PATH), PRESET).confidence.version;
    const confidenceMeta: ConfidenceMeta = { preset: PRESET, configVersion, judge: null };
    const checkResume = (current: ReportMeta['model']) => {
      if (previous === null) return;
      const problems = resumeMismatches(previous.meta, { mode: MODE, dataset: { ...previous.meta.dataset, version: splitManifest.version, split: SPLIT }, model: current, confidence: confidenceMeta });
      if (problems.length > 0) throw new Error(`이전 실행과 조건이 달라 이어 실행할 수 없음: ${problems.join(', ')}`);
    };
    if (MODE === 'mock') {
      // 전 단계 PNG 해시로 픽스처 인덱스 작성, 모의 제공자는 해시로 정답을 찾음
      const index: MockFixtureIndex = {};
      for (const set of allSets) {
        for (const file of set.files) index[file.fileHash] = { setId: set.label.setId, docId: file.docId, level: set.level, fields: file.fields };
      }
      await writeFile(FIXTURES_PATH, `${JSON.stringify(index)}\n`);
      const mock = new MockLlmProvider({}, NO_INJECTION);
      stepModel = { model: mock.model, promptVersion: mock.promptVersions.extract };
      if (JUDGE) judgeModel = { model: mock.judgeModel, promptVersion: mock.promptVersions.judge };
      if (judgeModel !== undefined) confidenceMeta.judge = { ...judgeModel };
      model = { id: mock.model, promptVersions: mock.promptVersions };
      const seed = Number(values.seed);
      const profile = z.enum(INJECTION_PROFILES).parse(values.injection);
      const rate = z.coerce.number().min(0).max(1).parse(values.rate);
      // uniform은 비율을 바꿀 수 있도록 종류별 환경변수로, 나머지는 프로필 이름으로 워커에 넘김 (SPEC 7.3)
      const mockRun = (key: EvalRun['key'], name: string, runProfile: InjectionProfile | null): EvalRun => {
        const cfg = runProfile === null ? NO_INJECTION : injectionProfile(runProfile, seed, rate);
        return {
          key,
          name,
          profile: runProfile,
          injection: cfg,
          childEnv: {
            MOCK_LLM: 'true',
            MOCK_FIXTURES_PATH: FIXTURES_PATH,
            MOCK_ERROR_SEED: String(cfg.seed),
            CONFIDENCE_PRESET: PRESET,
            JUDGE_ENABLED: String(JUDGE),
            MOCK_JUDGE_ERROR_RATE: String(JUDGE_ERROR_RATE),
            MOCK_INJECTION_PROFILE: runProfile === null || runProfile === 'uniform' ? '' : runProfile,
            MOCK_ERROR_RATE_VALUE_CHANGE: String(cfg.rates.valueChange),
            MOCK_ERROR_RATE_NULL_FIELD: String(cfg.rates.nullField),
            MOCK_ERROR_RATE_FORMAT: String(cfg.rates.formatViolation),
            MOCK_ERROR_RATE_RUN_MISMATCH: String(cfg.rates.runMismatch),
            MOCK_ERROR_RATE_MISCLASSIFY: String(cfg.rates.misclassify),
          },
        };
      };
      checkResume(model);
      runs = values['skip-none'] ? [] : [mockRun('none', '주입 없음', null)];
      runs.push(profile === 'uniform' ? mockRun('uniform', `균등 주입 ${rate}`, 'uniform') : mockRun('injected', `주입 있음 (${profile})`, profile));
      if (values.stress) runs.push(mockRun('stress', '스트레스 주입', 'stress'));
    } else {
      const store = new PrismaLlmCallStore(ctx.prisma);
      const provider = createClaudeProvider(env, store);
      stepModel = { model: provider.model, promptVersion: provider.promptVersions.extract };
      if (JUDGE) judgeModel = { model: provider.judgeModel, promptVersion: provider.promptVersions.judge };
      if (judgeModel !== undefined) confidenceMeta.judge = { ...judgeModel };
      model = { id: provider.model, promptVersions: provider.promptVersions };
      checkResume(model);
      // 판정 구성이면 단계별 문서당 불일치 필드 수로 판정 비용 추정 (SPEC 7.4)
      const judgeEstimate = JUDGE ? loadLlmConfig(env.LLM_CONFIG_PATH).judgeEstimate : null;
      let estimate = await estimateRunCost(provider, store, env, allSets, judgeEstimate);
      console.log(`모델 ${provider.model}, 프롬프트 ${provider.promptVersions.classify} / ${provider.promptVersions.extract}, ${judgeModel === undefined ? '판정 끔' : `판정 ${judgeModel.model} ${judgeModel.promptVersion}`}`);
      printEstimate(estimate, env);
      if (estimate.estimateTotal > estimate.limit && FIT_BUDGET) {
        // 우선순위 앞에서부터 세트별 기준 추정(전 단계, 필요한 보조 세트 포함)을 더해 한도 안의 가장 긴 앞부분만 남김
        const costOf = new Map<string, number>();
        for (const row of estimate.rows) {
          const setId = row.doc.slice(0, 'set-0000'.length);
          costOf.set(setId, (costOf.get(setId) ?? 0) + row.cost);
        }
        const kept: ClaimSetLabel[] = [];
        const counted = new Set<string>();
        let total = 0;
        for (const label of picked) {
          const ids = [label.setId, ...(label.expected.duplicateOf === null ? [] : [label.expected.duplicateOf])].filter((id) => !counted.has(id));
          const cost = ids.reduce((sum, id) => sum + (costOf.get(id) ?? 0), 0);
          if (total + cost > estimate.limit) break;
          total += cost;
          ids.forEach((id) => counted.add(id));
          kept.push(label);
        }
        if (kept.length === 0) throw new Error(`첫 세트만으로도 허용 한도 ${usd(estimate.limit)}를 넘음`);
        const excluded = picked.slice(kept.length).map((label) => label.setId);
        const scenarios = (targets: ClaimSetLabel[]) => {
          const counts: Record<string, number> = {};
          for (const label of targets) counts[label.scenario] = (counts[label.scenario] ?? 0) + 1;
          return Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ');
        };
        const message = `한도 맞춤: 기준 추정 ${usd(estimate.estimateTotal)} > 허용 한도 ${usd(estimate.limit)}, 대상 ${picked.length}세트 중 우선순위 앞 ${kept.length}세트(${scenarios(kept)})만 실행하고 ${excluded.length}세트 제외`;
        console.log(`\n${message}\n제외: ${excluded.join(', ')}`);
        fitNotes.push(message);
        plan = planLevels(kept);
        setsByLevel = await loadLevels(plan);
        allSets = [...setsByLevel.values()].flat();
        estimate = await estimateRunCost(provider, store, env, allSets, judgeEstimate);
        printEstimate(estimate, env);
        if (sample !== null) sampleMeta = { name: sample.name, total: sample.sets.length, used: setsWithPrevious(kept), excluded };
      } else if (sample !== null) {
        sampleMeta = { name: sample.name, total: sample.sets.length, used: setsWithPrevious(picked), excluded: [] };
      }
      estimateMaxUsd = estimate.estimateTotal;
      // 추정은 참고용 경고, 실제 차단은 자식 워커 월 상한(누적 실비 기준)과 한도 중단이 맡음 (SPEC 6.6, 7.4)
      if (estimate.estimateTotal > estimate.limit) {
        console.log(`경고: 기준 추정 ${usd(estimate.estimateTotal)}이 허용 한도 ${usd(estimate.limit)}를 넘습니다. 누적 실비가 한도에 닿으면 그 단계에서 멈추고 끝난 claim만 집계합니다.`);
      }
      if (values['dry-run']) {
        console.log('--dry-run: 예상 비용만 확인하고 실행하지 않습니다.');
        return;
      }
      // 워커의 월 상한을 이번 달 누적 + 허용 한도로 낮춰 실행 중에도 이번 실행 한도를 넘지 않게 함
      runs = [{
        key: 'real',
        name: '실모델',
        profile: null,
        injection: null,
        childEnv: { MOCK_LLM: 'false', CONFIDENCE_PRESET: PRESET, JUDGE_ENABLED: String(JUDGE), LLM_MONTHLY_BUDGET_USD: String(roundUsd(estimate.monthSpent + estimate.limit)) },
      }];
    }

    if (previous !== null) {
      const [only, ...rest] = runs;
      if (only === undefined || rest.length > 0) throw new Error('--resume은 실행 하나만 이어 붙임, 모의는 --skip-none 필요');
      if (!isDeepStrictEqual(injectionMeta(only), previous.meta.injection)) throw new Error('이전 실행과 주입 설정이 달라 이어 실행할 수 없음');
    }

    for (const run of runs) {
      console.log(`\n=== ${run.name} ===`);
      const runStarted = new Date();
      const runCases: EvalCase[] = [];
      const documentIds = new Set<string>();
      let steps: StoredStep[] = previous?.steps ?? [];
      let aborted: { level: number; reason: string } | null = null;
      for (const level of LEVELS) {
        const sets = setsByLevel.get(level) ?? [];
        if (sets.length === 0) continue;
        const result = await runLevel(ctx, run, sets, stepModel, judgeModel, plan.get(level)?.auxiliary ?? new Set(), previous?.steps ?? [], runCases.length);
        steps = mergeSteps(steps, result.steps);
        runCases.push(...result.cases);
        result.documentIds.forEach((id) => documentIds.add(id));
        if (result.aborted !== null) {
          aborted = { level, reason: result.aborted };
          break;
        }
      }
      const recorded = await ctx.prisma.llmCall.findMany({ where: { createdAt: { gte: runStarted } }, select: { documentId: true, step: true, costUsd: true, latencyMs: true } });
      const { own: calls, others } = splitRunCalls(recorded, documentIds);
      if (others.length > 0) console.log(`  같은 시간의 다른 모델 호출 ${others.length}건은 이 실행의 실비에서 제외`);
      if (MODE === 'mock') assertNoRealCalls(calls);
      const runUsd = roundUsd(calls.reduce((sum, call) => sum + Number(call.costUsd.toString()), 0));
      const byStep = new Map<string, { calls: number; usd: number }>();
      for (const call of calls) {
        const entry = byStep.get(call.step) ?? { calls: 0, usd: 0 };
        byStep.set(call.step, { calls: entry.calls + 1, usd: entry.usd + Number(call.costUsd.toString()) });
      }
      const stepText = [...byStep].map(([step, entry]) => `${step} ${entry.calls}건 ${usd(entry.usd)}`).join(', ');
      console.log(`  이번 실행 실비 ${usd(runUsd)}, 호출 ${calls.length}건${stepText === '' ? '' : ` (${stepText})`}`);
      // 이어 실행이면 이전 claim과 합치고 비용과 호출 수도 더함
      const cases = previous === null ? runCases : mergeCases(previous.cases, runCases);
      const actualUsd = roundUsd(runUsd + (previous?.meta.cost.actualUsd ?? 0));
      const llmCalls = calls.length + (previous?.meta.cost.llmCalls ?? 0);
      const notes = MODE === 'mock'
        ? ['모의 제공자는 열화 단계와 무관하게 정답을 돌려주므로 단계별 차이는 파일 해시에 따른 주입 결정에서만 생깁니다.']
        : ['실모델 실행이며 오류 주입은 없습니다.', ...fitNotes];
      if (resumeNote !== null) {
        notes.push(`${resumeNote}. 비용과 호출 수는 두 실행의 합(이전 ${usd(previous?.meta.cost.actualUsd ?? 0)}, 이번 ${usd(runUsd)})이고, 예상은 이번 실행분의 기준 추정입니다. 지연은 합친 claim 원자료의 호출 기록으로 계산합니다.`);
      }
      if (aborted !== null) {
        const skipped = LEVELS.filter((level) => level > aborted.level).map((level) => `L${level}`);
        notes.push(`L${aborted.level}에서 중단, 분기까지 끝난 claim ${runCases.length}건만 집계${skipped.length > 0 ? `, ${skipped.join(', ')} 미실행` : ''}: ${aborted.reason}`);
      }
      notes.push(`신뢰도 구성 ${PRESET} (${confidenceMeta.configVersion}, SPEC 7.5).`);
      if (JUDGE && MODE === 'mock') {
        notes.push(`회차 불일치 필드 판정 신호 켬 (SPEC 7.5). 모의 판정 오답 비율 ${JUDGE_ERROR_RATE}은 가정값이며 신호 효과의 근거가 아닙니다 (SPEC 7.3).`);
      }
      if (JUDGE && MODE === 'real' && judgeModel !== undefined) {
        notes.push(`회차 불일치 필드는 ${judgeModel.model} (${judgeModel.promptVersion})로 판정하며 판정 호출 비용이 실비와 호출 수에 포함됩니다 (SPEC 7.5).`);
      }
      if (run.injection !== null && run.injection !== NO_INJECTION) {
        notes.push('주입 비율은 문서마다 종류별 독립 확률이며, 형식 위반은 한 회차의 두 시도가 모두 실패한 경우만 주입으로 셉니다.');
      }
      const meta: ReportMeta = {
        title: reportTitle(`평가 리포트 (${MODE === 'mock' ? '모의' : '실모델'}, ${SPLIT === 'holdout' ? '홀드아웃' : '개발용'}, ${run.name})`, SPLIT),
        mode: MODE,
        injection: injectionMeta(run),
        generatedAt: new Date().toISOString(),
        gitCommit: commit,
        dataset: {
          version: splitManifest.version,
          split: SPLIT,
          seed: manifest.config.seed,
          referenceDate: manifest.config.referenceDate,
          scenarioCounts: manifest.scenarioCounts,
          evaluatedSets: new Set(cases.map((c) => c.setId)).size,
          claims: cases.length,
          documents: cases.reduce((sum, c) => sum + c.documents.length, 0),
          levels: LEVELS,
          auxiliarySets: [...new Set([...plan.values()].flatMap(({ auxiliary }) => [...auxiliary]))].filter((setId) => !cases.some((c) => c.setId === setId)),
        },
        model,
        rules: { claimDeadlineYears: env.RULE_CLAIM_DEADLINE_YEARS, autoApproveLimit: env.RULE_AUTO_APPROVE_LIMIT_KRW },
        confidenceThreshold: await confidenceThreshold(ctx, env),
        confidence: confidenceMeta,
        cost: { estimateMaxUsd, actualUsd, llmCalls },
        notes,
      };
      if (MODE === 'real') {
        const latencies = (previous === null ? calls.map((call) => call.latencyMs) : cases.flatMap((c) => c.documents.flatMap((d) => (d.calls ?? []).map((call) => call.latencyMs)))).sort((a, b) => a - b);
        const durations = cases.flatMap((c) => (c.durationMs === undefined ? [] : [c.durationMs]));
        const documents = cases.reduce((sum, c) => sum + c.documents.length, 0);
        meta.latency = {
          callAvgMs: Math.round(mean(latencies)),
          callP95Ms: percentile(latencies, 0.95),
          callMaxMs: latencies.at(-1) ?? 0,
          claimAvgMs: Math.round(mean(durations)),
          claimMaxMs: Math.max(0, ...durations),
        };
        meta.unitCost = { perDocumentUsd: documents === 0 ? 0 : roundUsd(actualUsd / documents), perClaimUsd: cases.length === 0 ? 0 : roundUsd(actualUsd / cases.length) };
        if (sampleMeta !== undefined) meta.sample = sampleMeta;
      }
      const report = buildReport(meta, computeMetrics(cases));
      printSummary(report);
      const analysis = MODE === 'real' ? analyzeRealRun(cases, { mockRate: INJECTION_RATE.uniform }) : null;
      const written = await saveReport(report, run, cases, analysis, MODE === 'real' || aborted !== null ? steps : null);
      if (aborted !== null) {
        console.log(`  중단됨, 이어 실행: 같은 명령에 --resume ${written[0] ?? ''}`);
        process.exitCode = 1;
      }
      if (MODE === 'real') await checkKeyExposure(written);
    }
  } finally {
    await closeFlowContext(ctx);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
