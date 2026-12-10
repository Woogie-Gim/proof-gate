import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { ClaimSetLabel } from '@proofgate/eval';
import { config } from 'dotenv';
import { z } from 'zod';
import { ERROR_KINDS, type ErrorKind, type InjectionConfig, NO_INJECTION, planInjections } from '../src/llm/error-injection';
import type { MockFixtureIndex } from '../src/llm/mock-fixtures';
import { MockLlmProvider } from '../src/llm/mock-llm.provider';
import { contentKey } from '../src/pipeline/content-key';
import { PipelineQueueService } from '../src/queue/pipeline-queue.service';
import {
  CONTENT_STEPS,
  EVAL_OUT,
  type SetInput,
  type SetOutcome,
  assertBuilt,
  closeFlowContext,
  collect as collectOutcome,
  createFlowContext,
  loadSetFiles,
  readLabel,
  readRenderedSetIds,
  reasonsOf,
  resetPipeline,
  sleep,
  startProcess,
  upload as uploadSet,
  waitForApi,
  waitForFinal as waitForClaims,
} from './flow-support';

// 모의 응답 한 흐름 통합 확인, 렌더한 PNG를 업로드해 분기까지 완주시키고 기대 분기와 비교
// 로컬 Postgres, Redis, SeaweedFS와 빌드된 dist가 필요해 pnpm run check에는 넣지 않음
// 예: pnpm --filter api flow:check -- --per-scenario 2 --level 2

config({ path: ['../../.env', '.env'], quiet: true });

const { values } = parseArgs({
  options: {
    'per-scenario': { type: 'string', default: '2' },
    sets: { type: 'string' },
    level: { type: 'string', default: '2' },
    rate: { type: 'string', default: '0.15' },
    seed: { type: 'string', default: '42' },
    port: { type: 'string', default: '3101' },
    timeout: { type: 'string', default: '120' },
  },
});

const FIXTURES_PATH = join(EVAL_OUT, 'mock-fixtures.json');
const PORT = Number(values.port);
const TIMEOUT_MS = Number(values.timeout) * 1000;
const IMPLEMENTED_RULES = new Set(['R-01']);

const ctx = createFlowContext(PORT, 'flow:check');
const { prisma } = ctx;
const pipelineQueue = new PipelineQueueService(ctx.queue);
const upload = (set: SetInput) => uploadSet(ctx, set);
const waitForFinal = (claimIds: string[]) => waitForClaims(ctx, claimIds, TIMEOUT_MS);
const collect = (set: SetInput, claimId: string) => collectOutcome(ctx, set, claimId);

const failures: string[] = [];
function check(ok: boolean, message: string): void {
  console.log(`${ok ? '통과' : '실패'}  ${message}`);
  if (!ok) failures.push(message);
}

// 렌더 매니페스트와 라벨에서 세트를 고르고 PNG 해시로 픽스처 인덱스 작성
async function loadSets(): Promise<SetInput[]> {
  const level = Number(values.level);
  const labels = await Promise.all((await readRenderedSetIds()).map(readLabel));

  const perScenario = Number(values['per-scenario']);
  const requested = values.sets?.split(',');
  const counts = new Map<string, number>();
  const selected = labels.filter((label) => {
    if (requested !== undefined) return requested.includes(label.setId);
    const count = counts.get(label.scenario) ?? 0;
    counts.set(label.scenario, count + 1);
    return count < perScenario;
  });

  const index: MockFixtureIndex = {};
  const sets: SetInput[] = [];
  for (const label of selected) {
    const set = await loadSetFiles(label, level);
    for (const file of set.files) {
      index[file.fileHash] = { setId: label.setId, docId: file.docId, fields: file.fields };
    }
    sets.push(set);
  }
  await writeFile(FIXTURES_PATH, `${JSON.stringify(index)}\n`);
  return sets;
}

// 현재 구현(R-01만)으로 잡을 수 있는 위반만 반영한 기대 분기, 주입 시나리오는 검출 보장 오류도 반영
function implementedExpectation(label: ClaimSetLabel): string {
  return label.expected.violations.some((rule) => IMPLEMENTED_RULES.has(rule)) ? 'NEEDS_REVIEW' : 'AUTO_APPROVED';
}

// 회차 비교, null, 스키마 위반으로 반드시 드러나는 주입 종류, 두 회차 같은 값 변경은 제외
const DETECTABLE: ReadonlySet<ErrorKind> = new Set(['nullField', 'runMismatch', 'formatViolation', 'misclassify']);

async function runScenario(name: string, injection: InjectionConfig, sets: SetInput[]): Promise<SetOutcome[]> {
  console.log(`\n=== 시나리오: ${name} ===`);
  await resetPipeline(ctx);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(PORT),
    MOCK_LLM: 'true',
    MOCK_FIXTURES_PATH: FIXTURES_PATH,
    MOCK_ERROR_SEED: String(injection.seed),
    MOCK_ERROR_RATE_VALUE_CHANGE: String(injection.rates.valueChange),
    MOCK_ERROR_RATE_NULL_FIELD: String(injection.rates.nullField),
    MOCK_ERROR_RATE_FORMAT: String(injection.rates.formatViolation),
    MOCK_ERROR_RATE_RUN_MISMATCH: String(injection.rates.runMismatch),
    MOCK_ERROR_RATE_MISCLASSIFY: String(injection.rates.misclassify),
  };
  const api = startProcess('main.js', env);
  const worker = startProcess('worker.js', env);
  try {
    await waitForApi(ctx);
    const started = Date.now();
    const claimIds = [];
    for (const set of sets) claimIds.push(await upload(set));
    await waitForFinal(claimIds);
    console.log(`${sets.length}세트, 문서 ${sets.reduce((sum, set) => sum + set.files.length, 0)}건 분기 완료 (${((Date.now() - started) / 1000).toFixed(1)}s)`);

    const outcomes = [];
    for (const [index, set] of sets.entries()) outcomes.push(await collect(set, claimIds[index] ?? ''));

    console.table(
      outcomes.map((outcome) => {
        const kindsByDoc = outcome.documents.map((doc) => ({ doc, kinds: planInjections(injection, doc.fileHash) }));
        const injected = kindsByDoc.flatMap(({ doc, kinds }) => kinds.map((kind) => `${doc.docId.replace(/^set-\d{4}-/, '')}:${kind}`));
        const detectable = kindsByDoc.some(({ kinds }) => kinds.some((kind) => DETECTABLE.has(kind)));
        const expected = detectable ? 'NEEDS_REVIEW' : implementedExpectation(outcome.input.label);
        const unimplemented = outcome.input.label.expected.violations.filter((rule) => !IMPLEMENTED_RULES.has(rule));
        // 값 변경은 R-01 금액에 걸릴 때만 드러나므로 기대와 다르면 판단 보류로 표시
        const onlyValueChange = injected.length > 0 && !detectable;
        const verdict = outcome.status === expected ? 'O' : onlyValueChange ? '△' : 'X';
        return {
          set: outcome.input.label.setId,
          scenario: outcome.input.label.scenario,
          라벨기대: outcome.input.label.expected.route,
          현재구현기대: unimplemented.length > 0 && !detectable ? `${expected} (${unimplemented.join(',')}=W4)` : expected,
          실제: outcome.status,
          일치: verdict,
          사유: reasonsOf(outcome),
          주입: injected.join(',') || '-',
        };
      }),
    );

    if (name === '주입 없음') {
      const mismatched = outcomes.filter((outcome) => outcome.status !== implementedExpectation(outcome.input.label));
      check(mismatched.length === 0, `주입 없음: 전 세트가 현재 구현 기준 기대 분기와 일치 (불일치 ${mismatched.length})`);
      await duplicateChecks(outcomes[0]);
    } else {
      reportInjection(injection, outcomes);
    }
    return outcomes;
  } finally {
    api.kill();
    worker.kill();
  }
}

function reportInjection(injection: InjectionConfig, outcomes: SetOutcome[]): void {
  const docs = outcomes.flatMap((outcome) => outcome.documents);
  const rows = ERROR_KINDS.map((kind) => {
    const hit = docs.filter((doc) => planInjections(injection, doc.fileHash).includes(kind));
    const reviewed = hit.filter((doc) => doc.status === 'NEEDS_REVIEW');
    return { 종류: kind, 주입문서: hit.length, 검수행: reviewed.length, 통과: hit.length - reviewed.length, 검출보장: DETECTABLE.has(kind) ? 'O' : 'X' };
  });
  console.log('\n주입 종류별 분기 (형식 위반은 재시도까지 실패한 문서만 집계)');
  console.table(rows);

  const missed = docs.filter((doc) => planInjections(injection, doc.fileHash).some((kind) => DETECTABLE.has(kind)) && doc.status !== 'NEEDS_REVIEW');
  check(missed.length === 0, `주입 있음: 검출 보장 오류가 주입된 문서는 모두 NEEDS_REVIEW (누락 ${missed.length})`);

  const escaped = docs.filter((doc) => {
    const kinds = planInjections(injection, doc.fileHash);
    return kinds.length > 0 && kinds.every((kind) => kind === 'valueChange') && doc.status === 'AUTO_APPROVED';
  });
  console.log(`참고  두 회차가 같은 값 변경만 주입되어 자동 승인된 문서 ${escaped.length}건: ${escaped.map((doc) => doc.docId).join(', ') || '-'}`);
}

// 모의 제공자의 모델과 프롬프트 버전으로 계산한 내용 단계 키 (SPEC 7.2)
const mockProvider = new MockLlmProvider({}, NO_INJECTION);
function contentKeysOf(fileHash: string): string[] {
  const keys = [
    contentKey('MASK', fileHash),
    contentKey('CLASSIFY', fileHash, { model: mockProvider.model, promptVersion: mockProvider.promptVersions.classify }),
    contentKey('EXTRACT', fileHash, { model: mockProvider.model, promptVersion: mockProvider.promptVersions.extract }),
  ];
  return keys.filter((key): key is string => key !== null);
}

async function contentRowCount(fileHashes: string[]): Promise<number> {
  return prisma.pipelineStep.count({ where: { contentHash: { in: fileHashes.flatMap(contentKeysOf) }, step: { in: [...CONTENT_STEPS] } } });
}

// 같은 파일 재업로드와 끝난 문서 재등록이 결과를 재사용하고 다시 실행하지 않는지 확인
async function duplicateChecks(original: SetOutcome | undefined): Promise<void> {
  if (original === undefined) return;
  const hashes = original.documents.map((doc) => doc.fileHash);
  console.log(`\n--- 중복 확인: ${original.input.label.setId} 재업로드 ---`);

  const contentBefore = await contentRowCount(hashes);
  const claimId = await upload(original.input);
  await waitForFinal([claimId]);
  const again = await collect(original.input, claimId);
  const newDocIds = (await prisma.document.findMany({ where: { claimId }, select: { id: true } })).map((doc) => doc.id);

  check(claimId !== original.claimId && newDocIds.length === hashes.length, `새 claim과 문서 ${newDocIds.length}건 기록 (documents.file_hash 중복 허용)`);
  check((await contentRowCount(hashes)) === contentBefore, `내용 단계 행 수 그대로 ${contentBefore}건 (새 행 없음)`);

  const logs = await prisma.auditLog.findMany({ where: { documentId: { in: newDocIds } }, select: { action: true, result: true } });
  const stepOf = (result: unknown) => z.object({ step: z.string() }).safeParse(result).data?.step;
  const contentStarted = logs.filter((log) => log.action === 'STEP_STARTED' && CONTENT_STEPS.some((step) => step === stepOf(log.result))).length;
  const contentReused = logs.filter((log) => log.action === 'STEP_REUSED' && CONTENT_STEPS.some((step) => step === stepOf(log.result))).length;
  check(contentStarted === 0, `새 문서의 MASK, CLASSIFY, EXTRACT 실행 0건 (모델 호출 없음)`);
  check(contentReused === hashes.length * CONTENT_STEPS.length, `내용 단계 STEP_REUSED ${contentReused}건 = 문서 ${hashes.length} x 3`);

  const statusesOf = (outcome: SetOutcome) => outcome.documents.map((doc) => `${doc.fileHash}:${doc.status}`).sort();
  check(JSON.stringify(statusesOf(again)) === JSON.stringify(statusesOf(original)), `재업로드 최종 상태가 원 업로드와 같음 (${again.status})`);

  console.log('\n--- 중복 확인: 끝난 문서 MASK 잡 재등록 ---');
  const target = original.documents[0];
  const doc = await prisma.document.findFirstOrThrow({ where: { claimId: original.claimId, fileHash: target?.fileHash ?? '' } });
  const attemptsOf = async () =>
    (await prisma.pipelineStep.findMany({ where: { OR: [{ documentId: doc.id }, { contentHash: { in: contentKeysOf(doc.fileHash) } }] }, select: { attempts: true } }))
      .reduce((sum, row) => sum + row.attempts, 0);
  const attemptsBefore = await attemptsOf();
  const reusedBefore = await prisma.auditLog.count({ where: { documentId: doc.id, action: 'STEP_REUSED' } });
  const startedBefore = await prisma.auditLog.count({ where: { action: 'STEP_STARTED' } });

  await pipelineQueue.enqueue(doc.id, 'MASK');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && (await prisma.auditLog.count({ where: { documentId: doc.id, action: 'STEP_REUSED' } })) < reusedBefore + 5) {
    await sleep(300);
  }
  await sleep(1000);

  const reusedAfter = await prisma.auditLog.count({ where: { documentId: doc.id, action: 'STEP_REUSED' } });
  const after = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
  check(reusedAfter - reusedBefore === 5, `5개 단계 모두 STEP_REUSED (${reusedAfter - reusedBefore}건)`);
  check((await prisma.auditLog.count({ where: { action: 'STEP_STARTED' } })) === startedBefore, '새로 실행된 단계 0건');
  check((await attemptsOf()) === attemptsBefore, `attempts 합계 그대로 ${attemptsBefore}`);
  check(after.status === doc.status, `문서 상태 그대로 ${after.status}`);
}

async function main(): Promise<void> {
  assertBuilt();
  const sets = await loadSets();
  console.log(`세트 ${sets.length}개 (L${values.level} PNG), 픽스처 ${FIXTURES_PATH}`);

  const rate = Number(values.rate);
  await runScenario('주입 없음', NO_INJECTION, sets);
  await runScenario('주입 있음', {
    seed: Number(values.seed),
    rates: { valueChange: rate, nullField: rate, formatViolation: rate, runMismatch: rate, misclassify: rate },
  }, sets);

  console.log(failures.length === 0 ? '\n결과: 전 항목 통과' : `\n결과: 실패 ${failures.length}건\n- ${failures.join('\n- ')}`);
  if (failures.length > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeFlowContext(ctx);
  });
