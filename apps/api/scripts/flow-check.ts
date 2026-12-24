import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { assertInSplit, type ClaimSetLabel, scriptArgs, selectSplit } from '@proofgate/eval';
import { config } from 'dotenv';
import { z } from 'zod';
import { ERROR_KINDS, type ErrorKind, INJECTION_RATE, type InjectionConfig, NO_INJECTION, planInjections, uniformRates } from '../src/llm/error-injection';
import type { MockFixtureIndex } from '../src/llm/mock-fixtures';
import { MockLlmProvider } from '../src/llm/mock-llm.provider';
import { contentKey } from '../src/pipeline/content-key';
import { PipelineQueueService } from '../src/queue/pipeline-queue.service';
import { loadQualityConfig } from '../src/quality/quality-score';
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
  loadSplitManifest,
  readDatasetManifest,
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
  args: scriptArgs(),
  options: {
    'per-scenario': { type: 'string', default: '2' },
    sets: { type: 'string' },
    level: { type: 'string', default: '2' },
    // 종류별 검출 경로 확인이 목적이라 소수 세트에서도 주입이 생기도록 스트레스 비율이 기본
    rate: { type: 'string', default: String(INJECTION_RATE.stress) },
    seed: { type: 'string', default: '42' },
    port: { type: 'string', default: '3101' },
    timeout: { type: 'string', default: '120' },
  },
});

const FIXTURES_PATH = join(EVAL_OUT, 'mock-fixtures.json');
const PORT = Number(values.port);
const TIMEOUT_MS = Number(values.timeout) * 1000;

const ctx = createFlowContext(PORT, 'flow:check');
const { prisma } = ctx;
const pipelineQueue = new PipelineQueueService(ctx.queue);
const upload = (set: SetInput) => uploadSet(ctx, set);
const waitForFinal = (claimIds: string[]) => waitForClaims(ctx, claimIds, TIMEOUT_MS);
const collect = (set: SetInput, claimId: string) => collectOutcome(ctx, set, claimId);

// R-03 원 세트처럼 비교표 밖에서 함께 올리는 보조 세트
const auxiliary = new Set<string>();

const failures: string[] = [];
function check(ok: boolean, message: string): void {
  console.log(`${ok ? '통과' : '실패'}  ${message}`);
  if (!ok) failures.push(message);
}

// 렌더 매니페스트와 라벨에서 개발용 세트만 고르고 PNG 해시로 픽스처 인덱스 작성
async function loadSets(): Promise<SetInput[]> {
  const level = Number(values.level);
  const splitManifest = await loadSplitManifest(await readDatasetManifest());
  const labels = selectSplit(await Promise.all((await readRenderedSetIds()).map(readLabel)), splitManifest, 'dev');

  const perScenario = Number(values['per-scenario']);
  const requested = values.sets?.split(',');
  if (requested !== undefined) assertInSplit(requested, splitManifest, 'dev');
  const counts = new Map<string, number>();
  const selected = labels.filter((label) => {
    if (requested !== undefined) return requested.includes(label.setId);
    const count = counts.get(label.scenario) ?? 0;
    counts.set(label.scenario, count + 1);
    return count < perScenario;
  });
  // R-03 세트는 원 세트가 먼저 처리돼 있어야 중복으로 판정되므로 원 세트를 보조로 추가
  for (const label of [...selected]) {
    const original = labels.find((candidate) => candidate.setId === label.expected.duplicateOf);
    if (original !== undefined && !selected.includes(original)) {
      selected.unshift(original);
      auxiliary.add(original.setId);
    }
  }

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

// 라벨 기대 분기, 주입 시나리오는 검출 보장 오류가 있으면 NEEDS_REVIEW
function labelExpectation(label: ClaimSetLabel): string {
  return label.expected.route;
}

// 회차 비교, null, 스키마 위반으로 반드시 드러나는 주입 종류, 두 회차 같은 값 변경은 제외
const DETECTABLE: ReadonlySet<ErrorKind> = new Set(['nullField', 'runMismatch', 'formatViolation', 'misclassify']);

// judge가 false면 회차 불일치가 항상 LOW_CONFIDENCE로 드러나는 기존 검출 보장 확인, true면 판정 경로 확인 (SPEC 7.5)
async function runScenario(name: string, injection: InjectionConfig, sets: SetInput[], judge = false): Promise<SetOutcome[]> {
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
    MOCK_INJECTION_PROFILE: '',
    JUDGE_ENABLED: String(judge),
  };
  const api = startProcess('main.js', env);
  const worker = startProcess('worker.js', env);
  try {
    await waitForApi(ctx);
    const started = Date.now();
    // R-03 세트는 앞선 claim 추출이 끝난 뒤 검증돼야 하므로 나머지 세트 분기 후 업로드
    const claimIdOf = new Map<SetInput, string>();
    for (const phase of [sets.filter((set) => set.label.scenario !== 'R-03'), sets.filter((set) => set.label.scenario === 'R-03')]) {
      const ids = [];
      for (const set of phase) {
        const claimId = await upload(set);
        claimIdOf.set(set, claimId);
        ids.push(claimId);
      }
      await waitForFinal(ids);
    }
    console.log(`${sets.length}세트, 문서 ${sets.reduce((sum, set) => sum + set.files.length, 0)}건 분기 완료 (${((Date.now() - started) / 1000).toFixed(1)}s)`);

    const all: SetOutcome[] = [];
    for (const set of sets) all.push(await collect(set, claimIdOf.get(set) ?? ''));
    if (auxiliary.size > 0) console.log(`보조 세트(R-03 원 세트, 비교표 제외): ${[...auxiliary].join(', ')}`);
    const outcomes = all.filter((outcome) => !auxiliary.has(outcome.input.label.setId));

    console.table(
      outcomes.map((outcome) => {
        const kindsByDoc = outcome.documents.map((doc) => ({ doc, kinds: planInjections(injection, doc.fileHash) }));
        const injected = kindsByDoc.flatMap(({ doc, kinds }) => kinds.map((kind) => `${doc.docId.replace(/^set-\d{4}-/, '')}:${kind}`));
        const detectable = kindsByDoc.some(({ kinds }) => kinds.some((kind) => DETECTABLE.has(kind) && (!judge || kind !== 'runMismatch')));
        const expected = detectable ? 'NEEDS_REVIEW' : labelExpectation(outcome.input.label);
        // 값 변경은 규칙에 걸리는 필드일 때만 드러나므로 기대와 다르면 판단 보류로 표시
        const onlyValueChange = injected.length > 0 && !detectable;
        const verdict = outcome.status === expected ? 'O' : onlyValueChange ? '△' : 'X';
        return {
          set: outcome.input.label.setId,
          scenario: outcome.input.label.scenario,
          라벨기대: outcome.input.label.expected.route,
          기대: expected,
          실제: outcome.status,
          일치: verdict,
          사유: reasonsOf(outcome),
          주입: injected.join(',') || '-',
        };
      }),
    );

    if (name === '주입 없음') {
      const mismatched = outcomes.filter((outcome) => outcome.status !== labelExpectation(outcome.input.label));
      check(mismatched.length === 0, `주입 없음: 전 세트가 라벨 기대 분기와 일치 (불일치 ${mismatched.length})`);
      const reasonMismatch = outcomes.filter((outcome) => {
        const reasons = new Set(outcome.documents.flatMap((doc) => doc.reasons));
        return outcome.input.label.expected.violations.some((rule) => !reasons.has(rule));
      });
      check(reasonMismatch.length === 0, `주입 없음: 위반 세트마다 기대 규칙 ID가 사유에 포함 (누락 ${reasonMismatch.length})`);
      await duplicateChecks(outcomes[0]);
    } else if (judge) {
      await judgeChecks(injection, outcomes);
    } else {
      reportInjection(injection, outcomes);
    }
    return outcomes;
  } finally {
    api.kill();
    worker.kill();
  }
}

// 판정 켬: 회차 불일치만 주입된 문서는 JUDGE 단계를 거치고, null, 형식 위반, 오분류 문서는 그대로 검수
async function judgeChecks(injection: InjectionConfig, outcomes: SetOutcome[]): Promise<void> {
  const docs = outcomes.flatMap((outcome) => outcome.documents);
  const rows = await ctx.prisma.pipelineStep.findMany({ where: { step: 'JUDGE', status: 'SUCCEEDED' }, select: { documentId: true } });
  const judged = new Set(rows.map((row) => row.documentId));
  const onlyMismatch = docs.filter((doc) => planInjections(injection, doc.fileHash).join() === 'runMismatch');
  const missing = onlyMismatch.filter((doc) => !judged.has(doc.documentId));
  check(onlyMismatch.length > 0 && missing.length === 0, `판정 켬: 회차 불일치만 주입된 문서는 모두 JUDGE 단계 실행 (누락 ${missing.length}/${onlyMismatch.length})`);
  const strict = docs.filter((doc) => planInjections(injection, doc.fileHash).some((kind) => kind !== 'runMismatch' && DETECTABLE.has(kind)));
  const leaked = strict.filter((doc) => doc.status !== 'NEEDS_REVIEW');
  check(leaked.length === 0, `판정 켬: null, 형식 위반, 오분류 주입 문서는 그대로 NEEDS_REVIEW (누락 ${leaked.length}/${strict.length})`);
  const approved = onlyMismatch.filter((doc) => doc.status === 'AUTO_APPROVED').length;
  console.log(`참고  회차 불일치만 주입된 문서 ${onlyMismatch.length}건 중 판정 후 자동 승인 ${approved}건, JUDGE 단계 ${rows.length}건 (모의 판정 오답 비율은 가정값)`);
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

  const valueChanged = docs.filter((doc) => planInjections(injection, doc.fileHash).includes('valueChange'));
  console.log('\n값 변경 주입 문서별 분기');
  console.table(valueChanged.map((doc) => ({ 문서: doc.docId, 주입: planInjections(injection, doc.fileHash).join(','), 상태: doc.status, 사유: doc.reasons.join(',') || '-' })));
  const escaped = valueChanged.filter((doc) => planInjections(injection, doc.fileHash).every((kind) => kind === 'valueChange') && doc.status === 'AUTO_APPROVED');
  console.log(`참고  두 회차가 같은 값 변경만 주입되어 자동 승인된 문서 ${escaped.length}건 / 값 변경 ${valueChanged.length}건: ${escaped.map((doc) => doc.docId).join(', ') || '-'}`);
}

// 모의 제공자의 모델과 프롬프트 버전으로 계산한 내용 단계 키 (SPEC 7.2)
const mockProvider = new MockLlmProvider({}, NO_INJECTION);
const qualityVersion = loadQualityConfig('config/quality.json').version;
function contentKeysOf(fileHash: string): string[] {
  const keys = [
    contentKey('MASK', fileHash),
    contentKey('QUALITY', fileHash, { model: 'quality', promptVersion: qualityVersion }),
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
  check(contentStarted === 0, `새 문서의 MASK, QUALITY, CLASSIFY, EXTRACT 실행 0건 (모델 호출 없음)`);
  check(contentReused === hashes.length * CONTENT_STEPS.length, `내용 단계 STEP_REUSED ${contentReused}건 = 문서 ${hashes.length} x ${CONTENT_STEPS.length}`);

  // 같은 파일을 새 claim으로 다시 내면 R-03 SAME_FILE로 검수 (SPEC 4.1)
  const r03 = await prisma.validation.findMany({ where: { documentId: { in: newDocIds }, ruleId: 'R-03' }, select: { passed: true, detail: true } });
  const codeOf = (detail: unknown) => z.object({ code: z.string().nullable() }).safeParse(detail).data?.code;
  const sameFile = r03.filter((row) => !row.passed && codeOf(row.detail) === 'SAME_FILE').length;
  const typedCount = again.documents.filter((doc) => doc.type !== '-').length;
  check(again.status === 'NEEDS_REVIEW' && again.documents.every((doc) => doc.type === '-' || doc.reasons.includes('R-03')), `재업로드 claim은 NEEDS_REVIEW, 문서마다 사유 R-03 (${reasonsOf(again)})`);
  check(sameFile === typedCount, `재업로드 문서의 R-03 code SAME_FILE ${sameFile}건 = 유형이 정해진 문서 ${typedCount}건`);

  console.log('\n--- 중복 확인: 끝난 문서 MASK 잡 재등록 ---');
  const target = original.documents[0];
  const doc = await prisma.document.findFirstOrThrow({ where: { claimId: original.claimId, fileHash: target?.fileHash ?? '' } });
  const attemptsOf = async () =>
    (await prisma.pipelineStep.findMany({ where: { OR: [{ documentId: doc.id }, { contentHash: { in: contentKeysOf(doc.fileHash) } }] }, select: { attempts: true } }))
      .reduce((sum, row) => sum + row.attempts, 0);
  const attemptsBefore = await attemptsOf();
  const reusedBefore = await prisma.auditLog.count({ where: { documentId: doc.id, action: 'STEP_REUSED' } });
  const startedBefore = await prisma.auditLog.count({ where: { action: 'STEP_STARTED' } });

  // MASK, QUALITY, CLASSIFY, EXTRACT, VALIDATE, ROUTE (판정 대상이 없으면 JUDGE 없음)
  const expectedReused = 6;
  await pipelineQueue.enqueue(doc.id, 'MASK');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && (await prisma.auditLog.count({ where: { documentId: doc.id, action: 'STEP_REUSED' } })) < reusedBefore + expectedReused) {
    await sleep(300);
  }
  await sleep(1000);

  const reusedAfter = await prisma.auditLog.count({ where: { documentId: doc.id, action: 'STEP_REUSED' } });
  const after = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
  check(reusedAfter - reusedBefore === expectedReused, `${expectedReused}개 단계 모두 STEP_REUSED (${reusedAfter - reusedBefore}건)`);
  check((await prisma.auditLog.count({ where: { action: 'STEP_STARTED' } })) === startedBefore, '새로 실행된 단계 0건');
  check((await attemptsOf()) === attemptsBefore, `attempts 합계 그대로 ${attemptsBefore}`);
  check(after.status === doc.status, `문서 상태 그대로 ${after.status}`);

  // 검수 재판정은 반려된 청구를 R-03 비교에서 빼지만 자동 분기는 그대로 검수로 보냄 (SPEC 4.1)
  console.log('\n--- 중복 확인: 앞선 청구를 모두 반려한 뒤 재제출 ---');
  await prisma.document.updateMany({ where: { claimId: { in: [original.claimId, claimId] } }, data: { status: 'REJECTED' } });
  const resubmittedId = await upload(original.input);
  await waitForFinal([resubmittedId]);
  const resubmitted = await collect(original.input, resubmittedId);
  check(
    resubmitted.documents.every((item) => item.status === 'NEEDS_REVIEW' && (item.type === '-' || item.reasons.includes('R-03'))),
    `반려된 청구의 재제출은 자동 승인되지 않고 NEEDS_REVIEW, 사유 R-03 (${reasonsOf(resubmitted)})`,
  );
}

async function main(): Promise<void> {
  assertBuilt();
  const sets = await loadSets();
  console.log(`세트 ${sets.length}개 (L${values.level} PNG), 픽스처 ${FIXTURES_PATH}`);

  const rate = Number(values.rate);
  await runScenario('주입 없음', NO_INJECTION, sets);
  await runScenario('주입 있음', { seed: Number(values.seed), rates: uniformRates(rate) }, sets);
  await runScenario('주입 있음, 판정 켬', { seed: Number(values.seed), rates: uniformRates(rate) }, sets, true);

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
