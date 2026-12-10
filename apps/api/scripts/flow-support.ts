import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { type ClaimSetLabel, claimSetLabelSchema } from '@proofgate/eval';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { PrismaClient } from '../src/generated/prisma/client';
import { PIPELINE_QUEUE } from '../src/queue/queue.constants';
import { sha256Hex } from '../src/storage/storage-key';

// flow:check와 flow:real 공용 헬퍼, 렌더 PNG 업로드부터 분기 결과 수집까지

export const REPO_ROOT = resolve(__dirname, '../../..');
export const API_DIR = resolve(__dirname, '..');
export const EVAL_OUT = join(REPO_ROOT, 'packages/eval/out');
export const RENDER_DIR = join(EVAL_OUT, 'render');
export const FINAL_STATUSES = ['AUTO_APPROVED', 'NEEDS_REVIEW'] as const;
export const CONTENT_STEPS = ['MASK', 'CLASSIFY', 'EXTRACT'] as const;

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
  const redisUrl = new URL(z.string().parse(process.env.REDIS_URL));
  if (!['localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname)) {
    throw new Error(`${purpose}는 파이프라인 테이블을 비우므로 로컬 DB에서만 실행`);
  }
  return {
    prisma: new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) }),
    queue: new Queue(PIPELINE_QUEUE, { connection: { host: redisUrl.hostname, port: Number(redisUrl.port || 6379) } }),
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

export function startProcess(entry: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, [join('dist', entry)], { cwd: API_DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[${entry}] ${chunk.toString()}`));
  return child;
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
  const response = await fetch(`http://localhost:${ctx.port}/documents`, { method: 'POST', body: form });
  if (!response.ok) {
    throw new Error(`업로드 실패 ${set.label.setId}: ${response.status} ${await response.text()}`);
  }
  return uploadResponseSchema.parse(await response.json()).claimId;
}

export async function waitForFinal(ctx: FlowContext, claimIds: string[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const notFinal = { claimId: { in: claimIds }, status: { notIn: [...FINAL_STATUSES] } };
  while (Date.now() < deadline) {
    if ((await ctx.prisma.document.count({ where: notFinal })) === 0) return;
    await sleep(300);
  }
  const stuck = await ctx.prisma.document.findMany({ where: notFinal, select: { id: true, status: true } });
  throw new Error(`분기 대기 시간 초과, 미완료 ${stuck.length}건: ${stuck.map((doc) => `${doc.id}=${doc.status}`).join(', ')}`);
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
