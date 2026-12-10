import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { z } from 'zod';
import { envSchema } from '../src/config/env';
import { createClaudeProvider } from '../src/llm/claude-provider.factory';
import { roundUsd } from '../src/llm/cost';
import { PrismaLlmCallStore } from '../src/llm/llm-call-ledger';
import {
  CONTENT_STEPS,
  type SetInput,
  type SetOutcome,
  assertBuilt,
  closeFlowContext,
  collect,
  createFlowContext,
  loadSetFiles,
  readLabel,
  reasonsOf,
  resetPipeline,
  startProcess,
  upload,
  waitForApi,
  waitForFinal,
} from './flow-support';

// 실모델 파이프라인 한 흐름 확인, MOCK_LLM=false 워커로 렌더 PNG 업로드부터 분기까지 완주
// 실제 API 비용이 들므로 pnpm run check와 CI에는 넣지 않고 ANTHROPIC_API_KEY가 있을 때만 실행
// 예: pnpm --filter api flow:real -- --sets set-0001:1,set-0021:2

config({ path: ['../../.env', '.env'], quiet: true });

const { values } = parseArgs({
  options: {
    // 세트ID:열화 단계 목록
    sets: { type: 'string', default: 'set-0001:1,set-0021:2' },
    port: { type: 'string', default: '3102' },
    timeout: { type: 'string', default: '300' },
  },
});

// 문서 1건 최대 호출 수: 분류 2시도 + 추출 2회차 x 2시도 (API 오류 재시도는 응답이 없어 비용 0)
const MAX_CALLS_PER_DOC = { classify: 2, extract: 4 };
const TIMEOUT_MS = Number(values.timeout) * 1000;

const failures: string[] = [];
function check(ok: boolean, message: string): void {
  console.log(`${ok ? '통과' : '실패'}  ${message}`);
  if (!ok) failures.push(message);
}

function usd(value: number): string {
  return `$${roundUsd(value).toFixed(6)}`;
}

function printSetupGuide(): void {
  console.log(`ANTHROPIC_API_KEY가 설정되어 있지 않아 실모델 파이프라인 확인을 실행하지 않습니다.

설정 방법
1. Claude Console(https://platform.claude.com)에서 API 키를 발급합니다.
2. 저장소 루트 .env에 ANTHROPIC_API_KEY=<발급한 키> 를 추가합니다. .env는 gitignore 대상이며 키를 커밋하지 않습니다.
3. 로컬 인프라(docker compose up -d)와 렌더 결과(pnpm --filter eval render -- --seed 42)를 준비합니다.
4. pnpm --filter api flow:real 을 다시 실행합니다. 실행 전에 예상 최대 비용을 먼저 보여 줍니다.

비용 상한: LLM_MONTHLY_BUDGET_USD(월), EVAL_RUN_BUDGET_USD(이번 실행 상한으로 사용)`);
}

const targetSchema = z.array(z.tuple([z.string().regex(/^set-\d{4}$/), z.coerce.number().int().min(1).max(3)]));

async function loadTargets(): Promise<SetInput[]> {
  const targets = targetSchema.parse(values.sets.split(',').map((entry) => entry.trim().split(':')));
  const sets: SetInput[] = [];
  for (const [setId, level] of targets) {
    sets.push(await loadSetFiles(await readLabel(setId), level));
  }
  return sets;
}

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    printSetupGuide();
    return;
  }
  assertBuilt();
  const env = envSchema.parse({ ...process.env, MOCK_LLM: 'false' });
  console.log('ANTHROPIC_API_KEY: 설정됨');

  const ctx = createFlowContext(Number(values.port), 'flow:real');
  const { prisma } = ctx;
  try {
    const sets = await loadTargets();
    const store = new PrismaLlmCallStore(prisma);
    const provider = createClaudeProvider(env, store);

    // 실행 전 예상 최대 비용, 모든 시도가 형식 위반으로 재시도되고 max_tokens를 다 쓴다고 가정
    const estimates = [];
    for (const set of sets) {
      for (const file of set.files) {
        const input = { fileHash: file.fileHash, bytes: file.bytes, mimeType: 'image/png' };
        const classify = await provider.estimateMaxCostUsd(input, 'CLASSIFY');
        const extract = await provider.estimateMaxCostUsd(input, 'EXTRACT', file.fields.type);
        estimates.push({ doc: file.docId, level: `L${set.level}`, maxCost: classify * MAX_CALLS_PER_DOC.classify + extract * MAX_CALLS_PER_DOC.extract });
      }
    }
    const estimateTotal = roundUsd(estimates.reduce((sum, row) => sum + row.maxCost, 0));
    const monthSpent = await store.monthToDateCostUsd(new Date());
    const limit = roundUsd(Math.min(env.EVAL_RUN_BUDGET_USD, env.LLM_MONTHLY_BUDGET_USD - monthSpent));

    console.log(`\n모델 ${provider.model}, 프롬프트 ${provider.promptVersions.classify} / ${provider.promptVersions.extract}`);
    console.log(`대상 claim ${sets.length}개, 문서 ${estimates.length}건 (${sets.map((set) => `${set.label.setId} ${set.label.scenario} L${set.level}`).join(', ')})`);
    console.table(estimates.map((row) => ({ ...row, maxCost: usd(row.maxCost) })));
    console.table([
      { 항목: '예상 최대 비용', 값: usd(estimateTotal) },
      { 항목: '이번 실행 상한 EVAL_RUN_BUDGET_USD', 값: usd(env.EVAL_RUN_BUDGET_USD) },
      { 항목: '이번 달 누적 (llm_calls)', 값: usd(monthSpent) },
      { 항목: '월 상한 LLM_MONTHLY_BUDGET_USD', 값: usd(env.LLM_MONTHLY_BUDGET_USD) },
      { 항목: '이번 실행 허용 한도', 값: usd(limit) },
    ]);
    if (estimateTotal > limit) {
      console.log(`예상 최대 비용 ${usd(estimateTotal)}이 허용 한도 ${usd(limit)}를 넘어 실행하지 않습니다. --sets로 대상을 줄이거나 상한을 조정하세요.`);
      process.exitCode = 1;
      return;
    }

    await resetPipeline(ctx);
    // 워커의 월 상한을 이번 달 누적 + 허용 한도로 낮춰 기존 호출 전 차단이 이번 실행 한도를 지키게 함
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PORT: values.port,
      MOCK_LLM: 'false',
      LLM_MONTHLY_BUDGET_USD: String(roundUsd(monthSpent + limit)),
    };
    const api = startProcess('main.js', childEnv);
    const worker = startProcess('worker.js', childEnv);
    try {
      await waitForApi(ctx);
      const runStarted = new Date();
      const started = Date.now();
      const claimIds = [];
      for (const set of sets) claimIds.push(await upload(ctx, set));
      await waitForFinal(ctx, claimIds, TIMEOUT_MS);
      console.log(`\n분기 완료 (${((Date.now() - started) / 1000).toFixed(1)}s)`);

      const outcomes: SetOutcome[] = [];
      for (const [index, set] of sets.entries()) outcomes.push(await collect(ctx, set, claimIds[index] ?? ''));
      console.table(outcomes.map((outcome) => ({
        set: outcome.input.label.setId,
        scenario: outcome.input.label.scenario,
        level: `L${outcome.input.level}`,
        라벨기대: outcome.input.label.expected.route,
        실제: outcome.status,
        사유: reasonsOf(outcome),
      })));
      for (const outcome of outcomes) {
        check(outcome.status === outcome.input.label.expected.route, `${outcome.input.label.setId} 최종 상태 ${outcome.status} = 라벨 기대 분기 ${outcome.input.label.expected.route}`);
      }

      const docIds = outcomes.flatMap((outcome) => outcome.documents.map((doc) => doc.documentId));
      const calls = await prisma.llmCall.findMany({ where: { documentId: { in: docIds } } });
      console.log('\n[llm_calls 문서별]');
      console.table(outcomes.flatMap((outcome) => outcome.documents.map((doc) => {
        const own = calls.filter((call) => call.documentId === doc.documentId);
        return {
          문서: doc.docId,
          분류: doc.type,
          상태: doc.status,
          분류호출: own.filter((call) => call.step === 'CLASSIFY').length,
          추출호출: own.filter((call) => call.step === 'EXTRACT').length,
          실패시도: own.filter((call) => !call.success).length,
          비용: usd(own.reduce((sum, call) => sum + Number(call.costUsd.toString()), 0)),
        };
      })));
      const everyDocCalled = outcomes.every((outcome) => outcome.documents.every((doc) => calls.some((call) => call.documentId === doc.documentId && call.step === 'CLASSIFY')));
      check(everyDocCalled, `모든 문서의 분류 호출이 llm_calls에 기록됨 (총 ${calls.length}건)`);

      // 같은 파일을 새 claim으로 다시 올려 내용 단계 결과 재사용 확인
      const first = outcomes[0];
      if (first !== undefined) {
        console.log(`\n--- 재업로드: ${first.input.label.setId} ---`);
        const reuploadStarted = new Date();
        const againId = await upload(ctx, first.input);
        await waitForFinal(ctx, [againId], TIMEOUT_MS);
        const again = await collect(ctx, first.input, againId);
        const newDocIds = again.documents.map((doc) => doc.documentId);
        const newCalls = await prisma.llmCall.count({ where: { createdAt: { gte: reuploadStarted } } });
        const logs = await prisma.auditLog.findMany({ where: { documentId: { in: newDocIds }, action: 'STEP_STARTED' }, select: { result: true } });
        const stepOf = (result: unknown) => z.object({ step: z.string() }).safeParse(result).data?.step;
        const contentStarted = logs.filter((log) => CONTENT_STEPS.some((step) => step === stepOf(log.result))).length;
        check(newCalls === 0, `재업로드 후 새 llm_calls ${newCalls}건 (캐시 재사용)`);
        check(contentStarted === 0, `재업로드 문서의 MASK, CLASSIFY, EXTRACT 실행 ${contentStarted}건`);
        console.log(`재업로드 최종 상태 ${again.status}, 사유 ${reasonsOf(again)}`);
      }

      const runCalls = await prisma.llmCall.findMany({ where: { createdAt: { gte: runStarted } } });
      const runCost = roundUsd(runCalls.reduce((sum, call) => sum + Number(call.costUsd.toString()), 0));
      console.log('\n[호출과 비용]');
      console.table([
        { 항목: '호출 수 (성공/전체)', 값: `${runCalls.filter((call) => call.success).length}/${runCalls.length}` },
        { 항목: '분류 / 추출 호출', 값: `${runCalls.filter((call) => call.step === 'CLASSIFY').length} / ${runCalls.filter((call) => call.step === 'EXTRACT').length}` },
        { 항목: '입력 / 출력 토큰', 값: `${runCalls.reduce((sum, call) => sum + call.inputTokens, 0)} / ${runCalls.reduce((sum, call) => sum + call.outputTokens, 0)}` },
        { 항목: '비용 합계 (실비)', 값: usd(runCost) },
        { 항목: '예상 최대 비용', 값: usd(estimateTotal) },
      ]);
      check(runCost <= limit, `실비 ${usd(runCost)} <= 허용 한도 ${usd(limit)}`);
    } finally {
      api.kill();
      worker.kill();
    }
  } finally {
    await closeFlowContext(ctx);
  }
  console.log(failures.length === 0 ? '\n결과: 전 항목 통과' : `\n결과: 실패 ${failures.length}건\n- ${failures.join('\n- ')}`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
