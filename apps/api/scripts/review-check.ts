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

// 실행마다 다른 병원 이름, 다른 청구와 R-03으로 겹치지 않게 함
function claimFields(claimAmount: number): ExtractedDocument[] {
  const place = { hospital: `확인용 ${randomBytes(6).toString('hex')}`, treatmentDate: '2026-10-07' };
  return [
    { type: 'CLAIM_FORM', claimant: '확인용', claimDate: '2026-10-08', claimAmount, accountHolder: '확인용' },
    { type: 'ITEMIZED_BILL', ...place, items: [{ name: '진찰료', amount: claimAmount }], total: claimAmount },
    { type: 'RECEIPT', ...place, patientName: '확인용', paidAmount: claimAmount },
  ];
}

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

interface CheckFile {
  fields: ExtractedDocument;
  fileHash: string;
}

function newFiles(claimAmount: number): CheckFile[] {
  return claimFields(claimAmount).map((fields) => ({ fields, fileHash: randomBytes(32).toString('hex') }));
}

interface CheckTask {
  taskId: string;
  documentId: string;
}

// 세 서류가 모두 검수 대기인 claim, 순서는 청구서, 세부내역서, 영수증
// files를 주면 같은 파일을 다시 낸 청구
async function createClaim(claimAmount = 30_000, files = newFiles(claimAmount)): Promise<[CheckTask, CheckTask, CheckTask]> {
  const claim = await prisma.claim.create({ data: {} });
  claimIds.push(claim.id);
  const tasks: CheckTask[] = [];
  for (const { fields, fileHash } of files) {
    const doc = await prisma.document.create({
      data: { claimId: claim.id, type: fields.type, status: 'NEEDS_REVIEW', fileHash, s3Key: 'review-check' },
    });
    await prisma.pipelineStep.create({ data: { documentId: doc.id, step: 'VALIDATE', status: 'SUCCEEDED', result: { violations: [], checks: [], fields } } });
    await prisma.validation.create({ data: { documentId: doc.id, ruleId: 'R-09', passed: true, detail: { applicable: false, code: null, evidence: [] } } });
    const task = await prisma.reviewTask.create({ data: { documentId: doc.id, reasons: ['LOW_CONFIDENCE'], snapshot: snapshotOf(fields) } });
    tasks.push({ taskId: task.id, documentId: doc.id });
  }
  return tasks as [CheckTask, CheckTask, CheckTask];
}

async function createTask(): Promise<CheckTask> {
  return (await createClaim())[0];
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
  await checkParallel(reviewer, '수정', 'corrections', (index) => ({ version: 0, corrections: [{ field: 'claimAmount', value: 1000 + index }] }), 'VERSION_CONFLICT');
  await checkRevalidation(reviewer);
  await checkResubmission(reviewer);
  await checkAcknowledgement(reviewer);
}

// 수정 후 재판정, 한도 초과 승인, 같은 claim의 서류 두 건 동시 처리
async function checkRevalidation(token: string): Promise<void> {
  const correct = (task: CheckTask, version: number, value: number) =>
    call(token, 'POST', `/review/tasks/${task.taskId}/corrections`, { version, corrections: [{ field: 'claimAmount', value }] });
  const approve = (task: CheckTask, version: number) => call(token, 'POST', `/review/tasks/${task.taskId}/approve`, { version });

  const [form, bill] = await createClaim();
  const broken = await correct(form, 0, 1);
  check(broken.status === 200 && JSON.stringify(broken.body.blockingRules) === '["R-01"]', '금액을 틀리게 수정 -> R-01 위반으로 재판정');
  const blocked = await Promise.all([approve(form, 1), approve(bill, 0)]);
  check(blocked.every((result) => result.status === 409 && result.body.code === 'RULE_VIOLATION'), '두 서류 승인 -> 409 RULE_VIOLATION');
  await correct(form, 1, 30_000);
  check((await approve(form, 2)).status === 200, '금액을 바로잡은 뒤 승인 -> 200');

  const [large] = await createClaim(1_500_000);
  const accepted = await approve(large, 0);
  check(accepted.status === 200 && JSON.stringify(accepted.body.violatedRules) === '["R-05"]', '한도 초과(R-05)만 남은 승인 -> 200');

  // 청구서를 틀리게 고치는 요청과 세부내역서 승인이 겹쳐도, 승인이 뒤에 처리되면 새 위반을 봐야 함
  let inconsistent = 0;
  for (let round = 0; round < PARALLEL; round++) {
    const [target, sibling] = await createClaim();
    await Promise.all([correct(target, 0, 1), approve(sibling, 0)]);
    const [fixLog, approveLog] = await Promise.all([
      prisma.auditLog.findFirst({ where: { documentId: target.documentId, action: 'REVIEW_CORRECTED' } }),
      prisma.auditLog.findFirst({ where: { documentId: sibling.documentId, action: 'REVIEW_APPROVED' } }),
    ]);
    if (fixLog === null || (approveLog !== null && approveLog.id > fixLog.id)) inconsistent++;
  }
  check(inconsistent === 0, `같은 청구의 수정과 승인 동시 ${PARALLEL}회 -> 위반을 놓친 승인 ${inconsistent}건`);
}

// 반려 전에는 같은 파일이 중복, 전 서류 반려 뒤에는 재제출 승인, 승인 뒤 또 내면 다시 중복
async function checkResubmission(token: string): Promise<void> {
  const files = newFiles(30_000);
  const first = await createClaim(30_000, files);
  const second = await createClaim(30_000, files);
  const approve = (task: CheckTask) => call(token, 'POST', `/review/tasks/${task.taskId}/approve`, { version: 0 });
  const duplicated = await approve(second[0]);
  check(duplicated.status === 409 && JSON.stringify(duplicated.body.rules) === '["R-03"]', '앞선 청구가 검수 중 -> 재제출 409 R-03');
  for (const task of first) await call(token, 'POST', `/review/tasks/${task.taskId}/reject`, { version: 0, note: '확인용 반려' });
  const results = [];
  for (const task of second) results.push((await approve(task)).status);
  check(results.join() === '200,200,200', `앞선 청구 반려 뒤 같은 파일 재제출 승인 -> ${results.join()}`);
  const [third] = await createClaim(30_000, files);
  check((await approve(third)).status === 409, '승인된 청구를 또 제출 -> 409');
}

// 확인 처리 뒤 승인, 다른 서류의 수정으로 무효, 확인과 수정 동시 처리
async function checkAcknowledgement(token: string): Promise<void> {
  const approve = (task: CheckTask, version: number) => call(token, 'POST', `/review/tasks/${task.taskId}/approve`, { version });
  const correct = (task: CheckTask, field: string, value: unknown) =>
    call(token, 'POST', `/review/tasks/${task.taskId}/corrections`, { version: 0, corrections: [{ field, value }] });
  const keyOf = async (task: CheckTask) => {
    const { body } = await call(token, 'GET', `/review/tasks/${task.taskId}`);
    return (body.rules as { ruleId: string; violationKey: string | null }[]).find((rule) => rule.ruleId === 'R-01')?.violationKey;
  };
  const acknowledge = (task: CheckTask, version: number, violationKey: unknown) =>
    call(token, 'POST', `/review/tasks/${task.taskId}/acknowledgements`, { version, ruleId: 'R-01', violationKey, note: '확인용 사유' });
  // 청구 금액이 세부내역 합계보다 작은 청구
  const partial = () => {
    const files = newFiles(30_000);
    for (const { fields } of files) if (fields.type === 'CLAIM_FORM') fields.claimAmount = 20_000;
    return createClaim(30_000, files);
  };

  const [form, bill, receipt] = await partial();
  check((await approve(form, 0)).status === 409, '부분 청구 승인 -> 409');
  check((await acknowledge(form, 0, await keyOf(form))).status === 200, '사유를 적어 R-01 확인 처리 -> 200');
  check((await approve(bill, 0)).status === 409, '확인하지 않은 다른 서류 승인 -> 409');
  await correct(receipt, 'patientName', '확인용');
  check((await approve(form, 1)).status === 409, '다른 서류 수정 뒤 확인 처리 무효 -> 409');
  await acknowledge(form, 1, await keyOf(form));
  check((await approve(form, 2)).status === 200, '다시 확인한 뒤 승인 -> 200');
  const logs = await prisma.auditLog.findMany({ where: { documentId: form.documentId, action: 'REVIEW_ACKNOWLEDGED' } });
  const allowed = logs.every((log) => Object.keys(log.result as object).sort().join() === 'ruleId,taskId');
  const history = await prisma.decision.count({ where: { documentId: form.documentId, action: 'ACKNOWLEDGE_VIOLATION', ruleId: 'R-01' } });
  check(logs.length === 2 && allowed && history === 2, '확인 처리 감사 로그는 작업 id와 규칙 ID만, 결정 이력 2건');

  // 확인 처리는 수정보다 먼저 처리되면 지워지고, 뒤에 처리되면 키가 달라 거부됨
  let kept = 0;
  for (let round = 0; round < PARALLEL; round++) {
    const [target, sibling] = await partial();
    const key = await keyOf(target);
    await Promise.all([acknowledge(target, 0, key), correct(sibling, 'items', [{ name: '진찰료', amount: 29_999 }])]);
    if ((await approve(target, 0)).status === 200 || (await approve(target, 1)).status === 200) kept++;
  }
  check(kept === 0, `확인 처리와 수정 동시 ${PARALLEL}회 -> 낡은 확인으로 승인 ${kept}건`);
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
    env: { ...process.env, PORT: String(PORT), MOCK_LLM: 'true', ERP_MCP_URL: '' },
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
