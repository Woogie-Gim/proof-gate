import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { ExtractedDocument } from '@proofgate/schema';
import { PrismaPg } from '@prisma/adapter-pg';
import { config } from 'dotenv';
import { z } from 'zod';
import { PrismaClient } from '../src/generated/prisma/client';
import type { ReviewSnapshot } from '../src/review/review-snapshot';
import { API_DIR, assertBuilt, sleep } from './flow-support';

// 실제 Postgres에서 로그인부터 검수 결정까지 확인, 시드 계정 필요 (SPEC 7.11)
// 확인용 claim만 만들고 끝나면 그 claim의 행만 지움

config({ path: ['../../.env', '.env'], quiet: true });

const env = z
  .object({
    DATABASE_URL: z.url().refine((url) => ['localhost', '127.0.0.1'].includes(new URL(url).hostname), '로컬 DB에서만 실행'),
    SEED_UPLOADER_PASSWORD: z.string().min(12),
    SEED_REVIEWER_PASSWORD: z.string().min(12),
    SEED_ADMIN_PASSWORD: z.string().min(12),
  })
  .parse(process.env);

const PORT = 3105;
const PARALLEL = 10;
const BASE = `http://localhost:${PORT}`;
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const claimIds: string[] = [];
let failures = 0;

function check(ok: boolean, label: string): void {
  if (!ok) failures++;
  console.log(`${ok ? '통과' : '실패'}  ${label}`);
}

const bodySchema = z.record(z.string(), z.unknown());

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: bodySchema.parse(await response.json()) };
}

async function login(loginId: string, password: string): Promise<string> {
  const { status, body } = await call(null, 'POST', '/auth/login', { loginId, password });
  check(status === 200, `로그인 ${loginId} -> ${status}`);
  return z.string().parse(body.accessToken);
}

const CLAIM_FORM: ExtractedDocument = { type: 'CLAIM_FORM', claimant: '확인용', claimDate: '2026-10-08', claimAmount: 30_000, accountHolder: '확인용' };

function snapshotOf(fields: ExtractedDocument): ReviewSnapshot {
  const names = Object.keys(fields).filter((key) => key !== 'type');
  return {
    fields,
    fieldDetails: Object.fromEntries(names.map((name) => [name, { source: 'pending' as const, confidence: 0.5 }])),
    formatViolations: [],
    documentConfidence: 0.5,
    threshold: 0.8,
    confidenceVersion: 'review-check',
    model: 'review-check',
    promptVersion: 'review-check',
  };
}

// 검수 대기 문서 1건이 든 claim
async function createTask(): Promise<{ taskId: string; documentId: string }> {
  const claim = await prisma.claim.create({ data: {} });
  claimIds.push(claim.id);
  const doc = await prisma.document.create({
    data: { claimId: claim.id, type: 'CLAIM_FORM', status: 'NEEDS_REVIEW', fileHash: randomBytes(32).toString('hex'), s3Key: 'review-check' },
  });
  await prisma.validation.create({ data: { documentId: doc.id, ruleId: 'R-09', passed: true, detail: { applicable: false, code: null, evidence: [] } } });
  const task = await prisma.reviewTask.create({ data: { documentId: doc.id, reasons: ['LOW_CONFIDENCE'], snapshot: snapshotOf(CLAIM_FORM) } });
  return { taskId: task.id, documentId: doc.id };
}

async function cleanup(): Promise<void> {
  const documents = await prisma.document.findMany({ where: { claimId: { in: claimIds } }, select: { id: true } });
  const where = { documentId: { in: documents.map((doc) => doc.id) } };
  await prisma.$transaction([
    prisma.auditLog.deleteMany({ where }),
    prisma.decision.deleteMany({ where }),
    prisma.reviewTask.deleteMany({ where }),
    prisma.validation.deleteMany({ where }),
    prisma.pipelineStep.deleteMany({ where }),
    prisma.document.deleteMany({ where: { claimId: { in: claimIds } } }),
    prisma.claim.deleteMany({ where: { id: { in: claimIds } } }),
  ]);
}

async function waitForApi(): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const ok = await fetch(`${BASE}/health`).then((response) => response.ok, () => false);
    if (ok) return;
    await sleep(300);
  }
  throw new Error('API 기동 대기 시간 초과');
}

async function run(): Promise<void> {
  const reviewer = await login('reviewer', env.SEED_REVIEWER_PASSWORD);
  const uploader = await login('uploader', env.SEED_UPLOADER_PASSWORD);
  const admin = await login('admin', env.SEED_ADMIN_PASSWORD);
  check((await call(null, 'POST', '/auth/login', { loginId: 'reviewer', password: randomBytes(12).toString('hex') })).status === 401, '틀린 비밀번호 -> 401');

  const first = await createTask();
  const path = `/review/tasks/${first.taskId}`;
  for (const [name, token, expected] of [['로그인 없음', null, 401], ['업로더', uploader, 403], ['관리자', admin, 403]] as const) {
    check((await call(token, 'POST', `${path}/approve`, { version: 0 })).status === expected, `승인 권한 ${name} -> ${expected}`);
  }

  const list = await call(reviewer, 'GET', '/review/tasks?limit=100');
  check(list.status === 200 && Number(list.body.total) >= 1, `목록 -> ${list.status}, 미결 ${String(list.body.total)}건`);
  const detail = await call(reviewer, 'GET', path);
  const rules = z.array(z.object({ ruleId: z.string(), outcome: z.string() })).parse(detail.body.rules);
  check(detail.status === 200 && rules.some((rule) => rule.ruleId === 'R-09' && rule.outcome === 'NOT_APPLICABLE'), '상세 -> 200, 판정 불가 구분');

  check((await call(reviewer, 'POST', `${path}/approve`, { version: 0 })).status === 200, '승인 -> 200');
  const again = await call(reviewer, 'POST', `${path}/approve`, { version: 1 });
  check(again.status === 409 && again.body.code === 'ALREADY_DECIDED', '다시 승인 -> 409 ALREADY_DECIDED');

  const rejected = await createTask();
  check((await call(reviewer, 'POST', `/review/tasks/${rejected.taskId}/reject`, { version: 0, note: '확인용 반려' })).status === 200, '반려 -> 200');
  const statuses = await prisma.document.findMany({ where: { id: { in: [first.documentId, rejected.documentId] } }, select: { status: true }, orderBy: { createdAt: 'asc' } });
  check(statuses.map((doc) => doc.status).join() === 'APPROVED,REJECTED', '문서 상태 APPROVED, REJECTED');

  await checkParallel(reviewer, '승인', 'approve', () => ({ version: 0 }), 'ALREADY_DECIDED');
  await checkParallel(reviewer, '수정', 'corrections', (index) => ({ version: 0, corrections: [{ field: 'claimAmount', amount: 1000 + index }] }), 'VERSION_CONFLICT');
}

// 같은 version으로 동시에 보낸 요청 중 하나만 성공하고 기록도 1건씩만 남는지 확인
async function checkParallel(token: string, label: string, action: string, bodyOf: (index: number) => unknown, code: string): Promise<void> {
  const task = await createTask();
  const results = await Promise.all(Array.from({ length: PARALLEL }, (_, index) => call(token, 'POST', `/review/tasks/${task.taskId}/${action}`, bodyOf(index))));
  const succeeded = results.filter((result) => result.status === 200).length;
  const conflicted = results.filter((result) => result.status === 409 && result.body.code === code).length;
  const [decisions, logs, row] = await Promise.all([
    prisma.decision.count({ where: { documentId: task.documentId } }),
    prisma.auditLog.count({ where: { documentId: task.documentId } }),
    prisma.reviewTask.findUniqueOrThrow({ where: { id: task.taskId } }),
  ]);
  check(
    succeeded === 1 && conflicted === PARALLEL - 1 && decisions === 1 && logs === 1 && row.version === 1,
    `동시 ${label} ${PARALLEL}건 -> 성공 ${succeeded}, 409 ${code} ${conflicted}, 결정 ${decisions}, 감사 로그 ${logs}, version ${row.version}`,
  );
}

async function main(): Promise<void> {
  assertBuilt();
  const api = spawn(process.execPath, [join('dist', 'main.js')], {
    cwd: API_DIR,
    env: { ...process.env, PORT: String(PORT), MOCK_LLM: 'true' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  try {
    await waitForApi();
    await run();
  } finally {
    api.kill();
    await cleanup();
    await prisma.$disconnect();
  }
  console.log(failures === 0 ? '\n결과: 전 항목 통과' : `\n결과: 실패 ${failures}건`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
