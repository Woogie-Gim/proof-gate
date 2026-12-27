import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { type ClaimSetLabel, claimSetLabelSchema, type DatasetManifest, datasetManifestSchema, DatasetVersionError, manifestMismatches, type SplitManifest, splitManifestSchema } from '@proofgate/eval';
import type { DocumentType } from '@proofgate/schema';
import { JwtService } from '@nestjs/jwt';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue } from 'bullmq';
import { z } from 'zod';
import type { Env } from '../src/config/env';
import { PrismaClient } from '../src/generated/prisma/client';
import { CORE_FIELDS } from '../src/confidence/field-confidence';
import type { CallCostEstimate } from '../src/llm/claude-llm.provider';
import type { createClaudeProvider } from '../src/llm/claude-provider.factory';
import { roundUsd } from '../src/llm/cost';
import type { LlmCallStore } from '../src/llm/llm-call-ledger';
import type { JudgeEstimateConfig } from '../src/llm/llm-config';
import { costliestField, type DocumentEstimate, documentEstimate, ESTIMATE_STEPS, type EstimateStep, judgeFieldsPerDocument, sumSteps, totalOf } from '../src/llm/run-estimate';
import { contentKey, type StepModel } from '../src/pipeline/content-key';
import { resolveExtraction } from '../src/confidence/judge-signal';
import { extractResultSchema, judgeResultSchema } from '../src/pipeline/pipeline.service';
import { PIPELINE_QUEUE } from '../src/queue/queue.constants';
import { toRedisOptions } from '../src/queue/queue.module';
import { sha256Hex } from '../src/storage/storage-key';

// flow:check와 flow:real 공용 헬퍼, 렌더 PNG 업로드부터 분기 결과 수집까지

export const REPO_ROOT = resolve(__dirname, '../../..');
export const API_DIR = resolve(__dirname, '..');
export const EVAL_OUT = join(REPO_ROOT, 'packages/eval/out');
const DATASETS_DIR = join(REPO_ROOT, 'packages/eval/datasets');
export const RENDER_DIR = join(EVAL_OUT, 'render');
export const FINAL_STATUSES = ['AUTO_APPROVED', 'NEEDS_REVIEW'] as const;
export const CONTENT_STEPS = ['MASK', 'QUALITY', 'CLASSIFY', 'EXTRACT'] as const;

export interface SetFile {
  docId: string;
  path: string;
  fileHash: string;
  bytes: Buffer;
  fields: ClaimSetLabel['documents'][number]['fields'];
}

export interface SetInput {
  label: ClaimSetLabel;
  level: number;
  files: SetFile[];
}

export interface DocOutcome {
  documentId: string;
  docId: string;
  type: string;
  status: string;
  reasons: string[];
  fileHash: string;
}

export interface SetOutcome {
  input: SetInput;
  claimId: string;
  documents: DocOutcome[];
  status: string;
}

export interface FlowContext {
  prisma: PrismaClient;
  queue: Queue;
  port: number;
}

// 파이프라인 테이블을 비우므로 로컬 DB와 Redis만 허용
export function createFlowContext(port: number, purpose: string): FlowContext {
  const databaseUrl = z.string().parse(process.env.DATABASE_URL);
  const redisUrl = z.url().parse(process.env.REDIS_URL);
  if (!['localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname)) {
    throw new Error(`${purpose}는 파이프라인 테이블을 비우므로 로컬 DB에서만 실행`);
  }
  return {
    prisma: new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) }),
    queue: new Queue(PIPELINE_QUEUE, { connection: toRedisOptions(redisUrl) }),
    port,
  };
}

export async function closeFlowContext(ctx: FlowContext): Promise<void> {
  await ctx.queue.close();
  await ctx.prisma.$disconnect();
}

const manifestSchema = z.object({ files: z.array(z.object({ docId: z.string(), type: z.string(), png: z.string() })) });

export async function readRenderedSetIds(): Promise<string[]> {
  const manifestPath = join(RENDER_DIR, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error('렌더 결과 없음, pnpm --filter eval render -- --seed 42 먼저 실행');
  }
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  return [...new Set(manifest.files.map((file) => file.png.split('/')[0] ?? ''))];
}

export async function readLabel(setId: string): Promise<ClaimSetLabel> {
  return claimSetLabelSchema.parse(JSON.parse(await readFile(join(EVAL_OUT, 'labels', `${setId}.json`), 'utf8')));
}

// 생성된 라벨 전체의 매니페스트
export async function readDatasetManifest(): Promise<DatasetManifest> {
  const manifestPath = join(EVAL_OUT, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error('라벨 manifest 없음, pnpm --filter eval generate -- --seed 42 먼저 실행');
  return datasetManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
}

// 현재 라벨 전체와 일치하는 커밋된 분할 매니페스트, 없으면 평가하지 않음 (SPEC 6.8)
export async function loadSplitManifest(manifest: DatasetManifest): Promise<SplitManifest> {
  const labelsDir = join(EVAL_OUT, 'labels');
  const files = (await readdir(labelsDir)).filter((name) => name.endsWith('.json')).sort();
  const sets = await Promise.all(files.map(async (name) => claimSetLabelSchema.parse(JSON.parse(await readFile(join(labelsDir, name), 'utf8')))));
  const dataset = { manifest, sets };
  const candidates = existsSync(DATASETS_DIR) ? (await readdir(DATASETS_DIR)).filter((name) => name.endsWith('.json')).sort() : [];
  const reasons: string[] = [];
  for (const name of candidates) {
    const candidate = splitManifestSchema.parse(JSON.parse(await readFile(join(DATASETS_DIR, name), 'utf8')));
    const problems = manifestMismatches(candidate, dataset);
    if (problems.length === 0) return candidate;
    reasons.push(`${name}: ${problems[0] ?? ''}`);
  }
  throw new DatasetVersionError(
    `현재 라벨(${sets.length}세트)과 일치하는 분할 매니페스트가 packages/eval/datasets에 없음. 생성기나 규칙이 바뀌었으면 pnpm --filter eval split -- --seed ${manifest.config.seed}로 새 버전을 만들고 커밋하세요. ${reasons.join(' / ')}`,
  );
}

// 라벨의 서류마다 지정 단계 PNG를 읽고 파일 해시 계산
export async function loadSetFiles(label: ClaimSetLabel, level: number): Promise<SetInput> {
  const files: SetFile[] = [];
  for (const doc of label.documents) {
    const path = join(RENDER_DIR, label.setId, `${doc.fields.type}-L${level}.png`);
    if (!existsSync(path)) {
      throw new Error(`렌더 파일 없음: ${path}`);
    }
    const bytes = await readFile(path);
    files.push({ docId: doc.docId, path, fileHash: sha256Hex(bytes), bytes, fields: doc.fields });
  }
  return { label, level, files };
}

// 이전 실행의 단계 결과가 재사용되지 않도록 파이프라인 테이블과 큐 비움, llm_calls는 유지
export async function resetPipeline(ctx: FlowContext): Promise<void> {
  await ctx.prisma.$executeRawUnsafe(
    'TRUNCATE TABLE audit_logs, decisions, review_tasks, validations, extractions, pipeline_steps, documents, claims CASCADE',
  );
  await ctx.queue.obliterate({ force: true });
}

export function assertBuilt(): void {
  if (!existsSync(join(API_DIR, 'dist/main.js')) || !existsSync(join(API_DIR, 'dist/worker.js'))) {
    throw new Error('dist 없음, pnpm --filter api build 먼저 실행');
  }
}

// 이 실행에서 띄운 API만 받는 임시 서명 키
const FLOW_JWT_SECRET = randomBytes(48).toString('base64');

// erpMcpUrl을 주지 않으면 .env에 주소가 있어도 전기하지 않아 분기 상태가 최종으로 남음 (SPEC 7.12)
export function startProcess(entry: string, env: NodeJS.ProcessEnv, erpMcpUrl = ''): ChildProcess {
  const child = spawn(process.execPath, [join('dist', entry)], { cwd: API_DIR, env: { ...env, AUTH_JWT_SECRET: FLOW_JWT_SECRET, ERP_MCP_URL: erpMcpUrl }, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[${entry}] ${chunk.toString()}`));
  return child;
}

// 확인용 계정을 만들고 토큰 발급, 비밀번호 해시가 형식에 맞지 않아 로그인은 불가
export async function flowToken(ctx: FlowContext, role: 'UPLOADER' | 'REVIEWER' = 'UPLOADER'): Promise<string> {
  const loginId = role === 'UPLOADER' ? 'flow-script' : 'flow-script-reviewer';
  const user = await ctx.prisma.user.upsert({
    where: { loginId },
    create: { loginId, name: '흐름 확인 스크립트', role, passwordHash: 'disabled' },
    update: {},
  });
  return new JwtService({ secret: FLOW_JWT_SECRET }).signAsync({ sub: user.id }, { algorithm: 'HS256', expiresIn: 300 });
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((done) => setTimeout(done, ms));
}

export async function waitForApi(ctx: FlowContext): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://localhost:${ctx.port}/health`)).ok) return;
    } catch {
      // 기동 전 연결 거부는 재시도
    }
    await sleep(300);
  }
  throw new Error('API 기동 대기 시간 초과');
}

const uploadResponseSchema = z.object({ claimId: z.string(), documents: z.array(z.object({ id: z.string(), fileHash: z.string() })) });

export async function upload(ctx: FlowContext, set: SetInput): Promise<string> {
  const form = new FormData();
  for (const file of set.files) {
    form.append('files', new Blob([new Uint8Array(file.bytes)], { type: 'image/png' }), `${file.docId}.png`);
  }
  const response = await fetch(`http://localhost:${ctx.port}/documents`, { method: 'POST', body: form, headers: { authorization: `Bearer ${await flowToken(ctx)}` } });
  if (!response.ok) {
    throw new Error(`업로드 실패 ${set.label.setId}: ${response.status} ${await response.text()}`);
  }
  return uploadResponseSchema.parse(await response.json()).claimId;
}

// 모든 문서가 분기될 때까지 대기, shouldAbort가 사유를 돌려주면 대기를 멈추고 그 사유를 반환
export async function waitForFinal(
  ctx: FlowContext,
  claimIds: string[],
  timeoutMs: number,
  shouldAbort?: () => Promise<string | null>,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  const notFinal = { claimId: { in: claimIds }, status: { notIn: [...FINAL_STATUSES] } };
  while (Date.now() < deadline) {
    if ((await ctx.prisma.document.count({ where: notFinal })) === 0) return null;
    const reason = shouldAbort === undefined ? null : await shouldAbort();
    if (reason !== null) return reason;
    await sleep(300);
  }
  const stuck = await ctx.prisma.document.findMany({ where: notFinal, select: { id: true, status: true } });
  throw new Error(`분기 대기 시간 초과, 미완료 ${stuck.length}건, 일부: ${stuck.slice(0, 5).map((doc) => `${doc.id}=${doc.status}`).join(', ')}`);
}

// 비용 상한 차단(BudgetExceededError)으로 실패한 단계가 있으면 그 오류 메시지
export async function budgetBlocked(ctx: FlowContext): Promise<string | null> {
  const step = await ctx.prisma.pipelineStep.findFirst({ where: { status: 'FAILED', error: { contains: '비용 상한 초과' } }, select: { error: true } });
  return step?.error ?? null;
}

function toReasons(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((reason): reason is string => typeof reason === 'string') : [];
}

// claim 문서별 최종 상태와 검수 사유, 문서 중 하나라도 NEEDS_REVIEW면 세트도 NEEDS_REVIEW
export async function collect(ctx: FlowContext, set: SetInput, claimId: string): Promise<SetOutcome> {
  const docs = await ctx.prisma.document.findMany({ where: { claimId }, include: { reviewTasks: true }, orderBy: { createdAt: 'asc' } });
  const documents = docs.map((doc) => ({
    documentId: doc.id,
    docId: set.files.find((file) => file.fileHash === doc.fileHash)?.docId ?? doc.id,
    type: doc.type ?? '-',
    status: doc.status,
    reasons: toReasons(doc.reviewTasks[0]?.reasons),
    fileHash: doc.fileHash,
  }));
  const status = documents.some((doc) => doc.status === 'NEEDS_REVIEW') ? 'NEEDS_REVIEW' : 'AUTO_APPROVED';
  return { input: set, claimId, documents, status };
}

export function reasonsOf(outcome: SetOutcome): string {
  return [...new Set(outcome.documents.flatMap((doc) => doc.reasons))].join(',') || '-';
}

export type AdoptedExtract = z.infer<typeof extractResultSchema> & { judgments: z.infer<typeof judgeResultSchema>['judgments'] };

// 파이프라인과 같은 내용 키로 EXTRACT 결과 조회, 재사용된 문서도 같은 행을 읽음 (분류 실패면 null)
// judgeModel을 주면 JUDGE 행이 있을 때 판정이 고른 회차 값을 채택 값에 반영 (SPEC 7.5)
export async function adoptedExtract(ctx: FlowContext, fileHash: string, model: StepModel, judgeModel?: StepModel): Promise<AdoptedExtract | null> {
  const key = contentKey('EXTRACT', fileHash, model);
  if (key === null) return null;
  const row = await ctx.prisma.pipelineStep.findUnique({ where: { contentHash_step: { contentHash: key, step: 'EXTRACT' } } });
  if (row?.status !== 'SUCCEEDED') return null;
  const extract = extractResultSchema.parse(row.result);
  if (judgeModel === undefined) return { ...extract, judgments: [] };
  const judgeKey = contentKey('JUDGE', fileHash, { ...judgeModel, upstreamKey: key });
  const judgeRow = judgeKey === null ? null : await ctx.prisma.pipelineStep.findUnique({ where: { contentHash_step: { contentHash: judgeKey, step: 'JUDGE' } } });
  if (judgeRow?.status !== 'SUCCEEDED') return { ...extract, judgments: [] };
  const { judgments } = judgeResultSchema.parse(judgeRow.result);
  const [run1, run2] = extract.runs.map((run) => (run.ok ? run.fields : null));
  // 채택 값은 채택 신뢰도와 무관하므로 신뢰도 값은 표시용
  const resolved = resolveExtraction(extract.type, run1 ?? null, run2 ?? null, judgments, { enabled: true, adoptedConfidence: 1 });
  return { ...extract, fields: resolved.fields, judgments };
}

export interface RunEstimate {
  // cost는 기준 추정(보정 출력 토큰, 1시도), maxCost는 최악 추정(max_tokens 전부, 재시도 포함), 단계별 값은 steps
  rows: { doc: string; level: string; cost: number; maxCost: number; steps: DocumentEstimate }[];
  byStep: DocumentEstimate;
  estimateTotal: number;
  worstTotal: number;
  monthSpent: number;
  limit: number;
  // 문서 유형별 판정 비용 계산에 쓴 필드, 판정을 쓰지 않으면 비어 있음
  judgeFieldOf: Partial<Record<DocumentType, string>>;
}

export function usd(value: number): string {
  return `$${roundUsd(value).toFixed(6)}`;
}

// 실행 전 기준 추정과 최악 추정, 이번 실행 허용 한도 (SPEC 7.4 보정과 판정 추정, 6.6)
// judgeEstimate가 null이면 판정 비용 0
export async function estimateRunCost(
  provider: ReturnType<typeof createClaudeProvider>,
  store: LlmCallStore,
  env: Env,
  sets: readonly SetInput[],
  judgeEstimate: JudgeEstimateConfig | null,
): Promise<RunEstimate> {
  const rows: RunEstimate['rows'] = [];
  const judgeFieldOf: RunEstimate['judgeFieldOf'] = {};
  for (const set of sets) {
    const judgeFields = judgeFieldsPerDocument(judgeEstimate, set.level);
    for (const file of set.files) {
      const input = { fileHash: file.fileHash, bytes: file.bytes, mimeType: 'image/png' };
      const type = file.fields.type;
      const classify = await provider.estimateCallCostUsd(input, 'CLASSIFY');
      const extract = await provider.estimateCallCostUsd(input, 'EXTRACT', type);
      let judge: CallCostEstimate | null = null;
      if (judgeFields > 0) {
        // 가장 비싼 필드는 요청 텍스트로 정해지므로 유형마다 한 번만 전 필드를 계산
        const field = judgeFieldOf[type];
        if (field === undefined) {
          const costs = await Promise.all(CORE_FIELDS[type].map(async (name) => ({ field: name, cost: await provider.estimateJudgeCostUsd(input, type, name) })));
          const costliest = costliestField(costs);
          judgeFieldOf[type] = costliest.field;
          judge = costliest.cost;
        } else {
          judge = await provider.estimateJudgeCostUsd(input, type, field);
        }
      }
      const steps = documentEstimate(classify, extract, judge, judgeFields);
      rows.push({ doc: file.docId, level: `L${set.level}`, ...totalOf(steps), steps });
    }
  }
  const byStep = sumSteps(rows.map((row) => row.steps));
  const total = totalOf(byStep);
  const monthSpent = await store.monthToDateCostUsd(new Date());
  const limit = roundUsd(Math.min(env.EVAL_RUN_BUDGET_USD, env.LLM_MONTHLY_BUDGET_USD - monthSpent));
  return { rows, byStep, estimateTotal: roundUsd(total.cost), worstTotal: roundUsd(total.maxCost), monthSpent, limit, judgeFieldOf };
}

const ESTIMATE_ROW_LIMIT = 40;

const STEP_LABEL: Record<EstimateStep, string> = { classify: '분류', extract: '추출', judge: '판정' };

// 단계별 기준 추정 열, 최악은 합계 열에만
function stepColumns(steps: DocumentEstimate): Record<string, string> {
  return Object.fromEntries(ESTIMATE_STEPS.map((step) => [STEP_LABEL[step], usd(steps[step].cost)]));
}

export function printEstimate(estimate: RunEstimate, env: Env): void {
  if (estimate.rows.length <= ESTIMATE_ROW_LIMIT) {
    console.table(estimate.rows.map((row) => ({ doc: row.doc, level: row.level, ...stepColumns(row.steps), cost: usd(row.cost), maxCost: usd(row.maxCost) })));
  } else {
    // 문서가 많으면 단계별 합계만
    const byLevel = new Map<string, RunEstimate['rows']>();
    for (const row of estimate.rows) byLevel.set(row.level, [...(byLevel.get(row.level) ?? []), row]);
    console.table(Object.fromEntries([...byLevel].map(([level, rows]) => {
      const steps = sumSteps(rows.map((row) => row.steps));
      const total = totalOf(steps);
      return [level, { 문서: rows.length, ...stepColumns(steps), cost: usd(total.cost), maxCost: usd(total.maxCost) }];
    })));
  }
  const judgeFields = Object.entries(estimate.judgeFieldOf).map(([type, field]) => `${type} ${field}`).join(', ');
  console.table([
    ...ESTIMATE_STEPS.map((step) => ({
      항목: `${STEP_LABEL[step]}${step === 'judge' && judgeFields !== '' ? ` (필드 기준: ${judgeFields})` : ''}`,
      기준: usd(estimate.byStep[step].cost),
      최악: usd(estimate.byStep[step].maxCost),
    })),
    { 항목: '합계', 기준: usd(estimate.estimateTotal), 최악: usd(estimate.worstTotal) },
  ]);
  console.table([
    { 항목: '이번 실행 상한 EVAL_RUN_BUDGET_USD', 값: usd(env.EVAL_RUN_BUDGET_USD) },
    { 항목: '이번 달 누적 (llm_calls)', 값: usd(estimate.monthSpent) },
    { 항목: '월 상한 LLM_MONTHLY_BUDGET_USD', 값: usd(env.LLM_MONTHLY_BUDGET_USD) },
    { 항목: '이번 실행 허용 한도', 값: usd(estimate.limit) },
  ]);
}
