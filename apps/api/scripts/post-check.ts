import { type ChildProcess, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ClaimSetLabel, selectSplit } from '@proofgate/eval';
import type { ErpEntry } from '@proofgate/schema';
import { config } from 'dotenv';
import { Client as PgClient } from 'pg';
import { z } from 'zod';
import { EntryStore } from '../src/erp-mcp/entry-store';
import type { MockFixtureIndex } from '../src/llm/mock-fixtures';
import { ErpClient } from '../src/posting/erp-client';
import { postingKeyOf } from '../src/posting/posting-policy';
import {
  API_DIR,
  assertBuilt,
  closeFlowContext,
  createFlowContext,
  type FlowContext,
  flowToken,
  loadSetFiles,
  loadSplitManifest,
  readDatasetManifest,
  readLabel,
  readRenderedSetIds,
  resetPipeline,
  type SetInput,
  sleep,
  startProcess,
  upload,
  waitForApi,
} from './flow-support';

// 실제 Postgres에서 업로드, 승인, ERP 전기를 한 번에 확인 (SPEC 7.12)
// 개발 데이터를 건드리지 않도록 별도 DB와 Redis DB, 임시 ERP 저장소를 사용, 모의 응답과 개발용 세트만

config({ path: ['../../.env', '.env'], quiet: true });

const CHECK_DB = 'proofgate_check';
const CHECK_REDIS_DB = '/1';
const API_PORT = 3107;
const ERP_PORT = 3207;
const ERP_URL = `http://127.0.0.1:${ERP_PORT}/mcp`;
const LEVEL = 1;
const WAIT_MS = 60_000;

const workDir = mkdtempSync(join(tmpdir(), 'post-check-'));
const erpDbPath = join(workDir, 'erp.db');
const fixturesPath = join(workDir, 'fixtures.json');
const erp = new ErpClient(ERP_URL);
const processes = new Set<ChildProcess>();
const failures: string[] = [];

function check(ok: boolean, message: string): void {
  console.log(`${ok ? '통과' : '실패'}  ${message}`);
  if (!ok) failures.push(message);
}

// 로컬 Postgres에 확인용 DB만 새로 만들고 마이그레이션 적용
async function prepareDatabase(): Promise<void> {
  const url = new URL(z.url().parse(process.env.DATABASE_URL));
  const redis = new URL(z.url().parse(process.env.REDIS_URL));
  if (![url, redis].every((item) => ['localhost', '127.0.0.1'].includes(item.hostname))) throw new Error('로컬 DB와 Redis에서만 실행');
  if (url.pathname === `/${CHECK_DB}` || redis.pathname === CHECK_REDIS_DB) throw new Error('개발용 DB와 Redis DB가 확인용과 같음');

  const admin = new PgClient({ connectionString: url.href });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${CHECK_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${CHECK_DB}`);
  await admin.end();

  url.pathname = `/${CHECK_DB}`;
  redis.pathname = CHECK_REDIS_DB;
  process.env.DATABASE_URL = url.href;
  process.env.REDIS_URL = redis.href;
  execFileSync(process.execPath, [join('node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: API_DIR, stdio: ['ignore', 'ignore', 'inherit'] });
}

function track(child: ChildProcess): ChildProcess {
  processes.add(child);
  child.once('exit', () => processes.delete(child));
  return child;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  child.kill();
  await exited;
}

async function startErp(): Promise<ChildProcess> {
  const child = track(startProcess('erp-mcp.js', { ...process.env, ERP_MCP_HOST: '127.0.0.1', ERP_MCP_PORT: String(ERP_PORT), ERP_DB_PATH: erpDbPath, NODE_NO_WARNINGS: '1' }));
  await waitFor('ERP 기동', async () => (await fetch(`http://127.0.0.1:${ERP_PORT}/health`).catch(() => null))?.ok === true);
  return child;
}

async function waitFor(label: string, done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (await done()) return;
    await sleep(200);
  }
  throw new Error(`대기 시간 초과: ${label}`);
}

// 개발용 분할에서 정상 3세트와 R-01, R-05 1세트씩, 파일 해시로 모의 응답 픽스처 작성
async function loadSets(): Promise<{ normals: [SetInput, SetInput, SetInput]; mismatch: SetInput; overLimit: SetInput }> {
  const manifest = await loadSplitManifest(await readDatasetManifest());
  const labels = selectSplit(await Promise.all((await readRenderedSetIds()).map(readLabel)), manifest, 'dev');
  const pick = (scenario: ClaimSetLabel['scenario'], count: number, variant: string | null = null) => {
    const found = labels.filter((label) => label.scenario === scenario && (variant === null || label.variant === variant) && label.documents.length === 4).slice(0, count);
    if (found.length < count) throw new Error(`개발용 ${scenario} 세트 부족`);
    return Promise.all(found.map((label) => loadSetFiles(label, LEVEL)));
  };
  const normals = await pick('NORMAL', 3);
  const [mismatch] = await pick('R-01', 1, 'CLAIM_OVER_BILL');
  const [overLimit] = await pick('R-05', 1);
  if (mismatch === undefined || overLimit === undefined) throw new Error('세트 선택 실패');

  const index: MockFixtureIndex = {};
  for (const set of [...normals, mismatch, overLimit]) {
    for (const file of set.files) index[file.fileHash] = { setId: set.label.setId, docId: file.docId, fields: file.fields };
  }
  await writeFile(fixturesPath, JSON.stringify(index));
  return { normals: normals as [SetInput, SetInput, SetInput], mismatch, overLimit };
}

function expected(set: SetInput): Pick<ErpEntry, 'amount' | 'accountHolder' | 'maskedAccountNumber' | 'claimDate'> {
  const form = set.files.find((file) => file.fields.type === 'CLAIM_FORM')?.fields;
  const bank = set.files.find((file) => file.fields.type === 'BANK_COPY')?.fields;
  if (form?.type !== 'CLAIM_FORM' || bank?.type !== 'BANK_COPY' || form.claimAmount === null || form.accountHolder === null || form.claimDate === null) {
    throw new Error('라벨 값 없음');
  }
  return { amount: form.claimAmount, accountHolder: form.accountHolder, maskedAccountNumber: bank.maskedAccountNumber, claimDate: form.claimDate };
}

const matches = (entry: ErpEntry | null, values: Partial<ErpEntry>) =>
  entry !== null && Object.entries(values).every(([key, value]) => entry[key as keyof ErpEntry] === value);

async function run(ctx: FlowContext): Promise<void> {
  const { prisma } = ctx;
  const { normals, mismatch, overLimit } = await loadSets();
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORT: String(API_PORT), MOCK_LLM: 'true', MOCK_FIXTURES_PATH: fixturesPath, MOCK_INJECTION_PROFILE: '', CONFIDENCE_PRESET: 'C',
    ...Object.fromEntries(['VALUE_CHANGE', 'NULL_FIELD', 'FORMAT', 'RUN_MISMATCH', 'MISCLASSIFY'].map((kind) => [`MOCK_ERROR_RATE_${kind}`, '0'])),
  };
  const startWorker = () => track(startProcess('worker.js', env, ERP_URL));

  const erpProcess = await startErp();
  track(startProcess('main.js', env, ERP_URL));
  // 두 워커가 같은 큐를 처리
  const workers = [startWorker(), startWorker()];
  await waitForApi(ctx);

  const statusesOf = async (claimId: string) => (await prisma.document.findMany({ where: { claimId }, orderBy: { createdAt: 'asc' } })).map((doc) => doc.status);
  const allIn = (claimId: string, statuses: string[]) => async () => (await statusesOf(claimId)).every((status) => statuses.includes(status));
  const stepOf = (claimId: string) => prisma.pipelineStep.findFirst({ where: { step: 'POST', document: { claimId } } });
  const formOf = (claimId: string) => prisma.document.findFirstOrThrow({ where: { claimId, type: 'CLAIM_FORM' } });

  console.log('\n--- 자동 승인 청구 ---');
  const autoClaim = await upload(ctx, normals[0]);
  await waitFor('자동 승인 청구 전기', allIn(autoClaim, ['POSTED']));
  check(matches(await erp.getEntry(postingKeyOf(autoClaim)), expected(normals[0])), '업로드 -> 자동 승인 -> POSTED, ERP 값이 서류와 같음');
  check((await prisma.reviewTask.count({ where: { document: { claimId: autoClaim } } })) === 0, '검수 작업 없이 전기');

  console.log('\n--- 검수 승인 청구 (금액 수정) ---');
  const reviewer = await flowToken(ctx, 'REVIEWER');
  const review = async (path: string, body: unknown) => {
    const response = await fetch(`http://localhost:${API_PORT}/review/tasks/${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${reviewer}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`검수 요청 실패 ${path}: ${response.status} ${await response.text()}`);
  };
  const tasksOf = (claimId: string) => prisma.reviewTask.findMany({ where: { document: { claimId } }, include: { document: true }, orderBy: { createdAt: 'asc' } });
  const routed = ['AUTO_APPROVED', 'NEEDS_REVIEW'];

  const reviewClaim = await upload(ctx, mismatch);
  await waitFor('R-01 청구 분기', allIn(reviewClaim, routed));
  const bill = mismatch.files.find((file) => file.fields.type === 'ITEMIZED_BILL')?.fields;
  const corrected = bill?.type === 'ITEMIZED_BILL' ? bill.total : null;
  const tasks = await tasksOf(reviewClaim);
  const form = tasks.find((task) => task.document.type === 'CLAIM_FORM');
  if (form === undefined || corrected === null) throw new Error('R-01 청구서 검수 작업 없음');
  await review(`${form.id}/corrections`, { version: 0, corrections: [{ field: 'claimAmount', value: corrected }] });
  for (const [index, task] of tasks.entries()) {
    if (index === tasks.length - 1) {
      check((await stepOf(reviewClaim)) === null, '마지막 서류 승인 전에는 전기하지 않음');
    }
    await review(`${task.id}/approve`, { version: task.id === form.id ? 1 : 0 });
  }
  await waitFor('검수 승인 청구 전기', allIn(reviewClaim, ['POSTED']));
  check(matches(await erp.getEntry(postingKeyOf(reviewClaim)), { ...expected(mismatch), amount: corrected }), '검수 승인 -> POSTED, ERP 금액은 검수자가 고친 값');

  console.log('\n--- 일부 반려 청구 ---');
  const rejectedClaim = await upload(ctx, overLimit);
  await waitFor('R-05 청구 분기', allIn(rejectedClaim, routed));
  const [rejected, ...approved] = await tasksOf(rejectedClaim);
  if (rejected === undefined) throw new Error('R-05 검수 작업 없음');
  for (const task of approved) await review(`${task.id}/approve`, { version: 0 });
  await review(`${rejected.id}/reject`, { version: 0, note: '확인용 반려' });

  console.log('\n--- ERP 장애와 복구 ---');
  await stop(erpProcess);
  const [retryClaim, parallelClaim] = [await upload(ctx, normals[1]), await upload(ctx, normals[2])];
  const failed = async (claimId: string) => {
    const step = await stepOf(claimId);
    return step?.status === 'FAILED' && step.attempts === 3;
  };
  await waitFor('ERP 장애 최종 실패', async () => (await failed(retryClaim)) && (await failed(parallelClaim)));
  const statuses = [...(await statusesOf(retryClaim)), ...(await statusesOf(parallelClaim))];
  check(statuses.every((status) => status === 'AUTO_APPROVED') && (await stepOf(retryClaim))?.error === 'ERP_UNAVAILABLE', '3회 실패 뒤 승인 상태 유지, 사유 ERP_UNAVAILABLE');

  await startErp();
  execFileSync(process.execPath, ['--import', 'tsx', join('scripts', 'erp-retry.ts'), '--claim', retryClaim], { cwd: API_DIR, stdio: ['ignore', 'inherit', 'inherit'] });
  await waitFor('재등록 청구 전기', allIn(retryClaim, ['POSTED']));
  check(matches(await erp.getEntry(postingKeyOf(retryClaim)), expected(normals[1])), 'erp:retry로 다시 등록 -> POSTED');

  // 잡 ID를 다르게 넣어 두 워커가 같은 청구를 동시에 전기하게 함
  const parallelForm = await formOf(parallelClaim);
  await ctx.queue.addBulk(Array.from({ length: 8 }, (_, index) => ({
    name: 'POST', data: { documentId: parallelForm.id }, opts: { jobId: `parallel-${index}`, attempts: 5, backoff: { type: 'fixed', delay: 300 } },
  })));
  await waitFor('동시 전기', allIn(parallelClaim, ['POSTED']));
  await waitFor('동시 잡 소진', async () => (await ctx.queue.getJobCounts('waiting', 'active', 'delayed')).active === 0 && (await ctx.queue.getJobCountByTypes('waiting', 'delayed')) === 0);
  check((await stepOf(parallelClaim))?.attempts === 4, '같은 청구 POST 잡 8건 동시 처리 -> 새 실행은 1회');

  console.log('\n--- ERP 성공 뒤 중단된 청구 ---');
  const before = await erp.getEntry(postingKeyOf(autoClaim));
  await Promise.all(workers.map(stop));
  // ERP에는 전기되고 결과와 상태는 저장되지 않은 시점으로 되돌림
  await prisma.pipelineStep.updateMany({ where: { step: 'POST', document: { claimId: autoClaim } }, data: { status: 'RUNNING', result: {}, finishedAt: null, startedAt: new Date(Date.now() - 6 * 60_000) } });
  await prisma.document.updateMany({ where: { claimId: autoClaim }, data: { status: 'AUTO_APPROVED' } });
  startWorker();
  await waitFor('중단 청구 복구', allIn(autoClaim, ['POSTED']));
  const recovered = z.object({ entryId: z.string(), duplicate: z.boolean() }).parse((await stepOf(autoClaim))?.result);
  check(recovered.duplicate && recovered.entryId === before?.entryId, '워커 재기동으로 복구, ERP는 기존 전기를 돌려줌');

  // 워커 재기동 때의 누락 복구까지 지난 뒤에 확인
  check((await statusesOf(rejectedClaim)).includes('REJECTED') && !(await statusesOf(rejectedClaim)).includes('POSTED'), '일부 반려 청구는 POSTED 없음');
  check((await stepOf(rejectedClaim)) === null && (await erp.getEntry(postingKeyOf(rejectedClaim))) === null, '일부 반려 청구는 전기하지 않음');

  const store = new EntryStore(erpDbPath);
  check(store.count() === 4, `ERP 전기 총 ${store.count()}건 = 전기 대상 청구 4건`);
  store.close();

  const logs = JSON.stringify(await prisma.auditLog.findMany({ select: { action: true, result: true } }));
  const secrets = [...normals, mismatch, overLimit].flatMap((set) => [expected(set).accountHolder, expected(set).maskedAccountNumber ?? '']).filter((value) => value !== '');
  check(secrets.every((secret) => !logs.includes(secret)), '감사 로그에 이름과 계좌번호 없음');
  const summary = await prisma.auditLog.count({ where: { action: 'STATUS_CHANGED', result: { path: ['to'], equals: 'POSTED' } } });
  check(summary >= 16, `POSTED 전이 감사 로그 ${summary}건`);
}

async function main(): Promise<void> {
  assertBuilt();
  await prepareDatabase();
  const ctx = createFlowContext(API_PORT, 'post:check');
  const started = Date.now();
  try {
    await resetPipeline(ctx);
    await run(ctx);
  } finally {
    await Promise.all([...processes].map(stop));
    await ctx.queue.obliterate({ force: true });
    await closeFlowContext(ctx);
    rmSync(workDir, { recursive: true, force: true });
  }
  console.log(failures.length === 0 ? `\n결과: 전 항목 통과 (${((Date.now() - started) / 1000).toFixed(1)}s)` : `\n결과: 실패 ${failures.length}건\n- ${failures.join('\n- ')}`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
