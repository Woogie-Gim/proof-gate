import Anthropic, { APIError } from '@anthropic-ai/sdk';
import { documentSchemas, documentTypeSchema } from '@proofgate/schema';
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { classifyOutcome } from '../routing/classify-outcome';
import { BudgetExceededError } from './budget-guard';
import { type BudgetSource, backoffMs, ClaudeLlmProvider, type MessagesClient } from './claude-llm.provider';
import { monthlyBudget } from './claude-provider.factory';
import { costUsd } from './cost';
import { callValidated } from './llm-call';
import type { LlmCallRecord, LlmCallStore } from './llm-call-ledger';
import type { LlmConfig } from './llm-config';
import type { LlmInput } from './llm.types';
import { judgeOutputSchema } from './prompts/judge.v1';
import { resolveExtraction } from '../confidence/judge-signal';

const CONFIG: LlmConfig = {
  models: {
    small: { id: 'claude-haiku-5-5', pricing: { inputPerMTok: 0.1, outputPerMTok: 0.5 } },
    large: { id: 'claude-opus-5-5', pricing: { inputPerMTok: 4, outputPerMTok: 20 } },
  },
  requests: {
    classify: { maxTokens: 2048, estimateOutputTokens: 50, effort: 'low' },
    extract: { maxTokens: 4096, estimateOutputTokens: 200, effort: 'low' },
    judge: { maxTokens: 2048, estimateOutputTokens: 2048, effort: 'low' },
  },
  judgeEstimate: { fieldsPerDocument: { '1': 0.02, '2': 0.036, '3': 0.163 } },
};

const BANK_COPY = { type: 'BANK_COPY', accountHolder: '임연아', maskedAccountNumber: '648-****-***661' };

type FakeResponse = Anthropic.Message | Error;

// SDK messages.create 대체, 받은 요청을 쌓고 미리 정한 응답이나 오류를 순서대로 돌려줌
class FakeMessages implements MessagesClient {
  readonly requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  constructor(private readonly responses: FakeResponse[]) {}

  create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> {
    this.requests.push(params);
    const next = this.responses.shift();
    if (next === undefined) {
      return Promise.reject(new Error('가짜 응답 소진'));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}

// llm_calls 메모리 구현, spentBefore는 이번 달 이전 호출 누적
class MemoryStore implements LlmCallStore {
  readonly records: LlmCallRecord[] = [];
  constructor(private readonly spentBefore = 0) {}

  record(call: LlmCallRecord): Promise<void> {
    this.records.push(call);
    return Promise.resolve();
  }

  monthToDateCostUsd(): Promise<number> {
    return Promise.resolve(this.records.reduce((sum, call) => sum + call.costUsd, this.spentBefore));
  }
}

function message(output: unknown, options: { stopReason?: Anthropic.StopReason; input?: number; output?: number } = {}): Anthropic.Message {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content: [{ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output), citations: null }],
    stop_reason: options.stopReason ?? 'end_turn',
    stop_sequence: null,
    stop_details: null,
    container: null,
    usage: {
      input_tokens: options.input ?? 2100,
      output_tokens: options.output ?? 150,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      cache_creation: null,
      server_tool_use: null,
      service_tier: null,
      inference_geo: null,
    },
  } as Anthropic.Message;
}

function apiError(status: number, headers: Record<string, string> = {}): APIError {
  return APIError.generate(status, { type: 'error', error: { type: 'api_error', message: `status ${status}` } }, `status ${status}`, new Headers(headers));
}

let input: LlmInput;
beforeAll(async () => {
  const bytes = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#ffffff' } }).png().toBuffer();
  input = { fileHash: 'a'.repeat(64), bytes, mimeType: 'image/png' };
});

function setup(responses: FakeResponse[], options: { spentBefore?: number; cap?: number; budgets?: BudgetSource[] } = {}) {
  const client = new FakeMessages(responses);
  const store = new MemoryStore(options.spentBefore);
  const sleeps: number[] = [];
  const provider = new ClaudeLlmProvider({
    client,
    store,
    config: CONFIG,
    imageMaxEdge: 1500,
    maxApiRetries: 3,
    budgets: options.budgets ?? [monthlyBudget(store, options.cap ?? 5)],
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return { client, store, sleeps, provider };
}

const CONTEXT = { attempt: 1, documentId: 'doc-1' };

describe('ClaudeLlmProvider 요청', () => {
  it('소형 모델에 PNG 이미지와 구조화 출력 스키마를 보낸다', async () => {
    const { client, provider } = setup([message({ type: 'RECEIPT' })]);
    expect(await provider.classify(input, CONTEXT)).toBe('RECEIPT');

    const request = client.requests[0];
    expect(request?.model).toBe('claude-haiku-5-5');
    expect(request?.max_tokens).toBe(2048);
    expect(request?.output_config?.effort).toBe('low');
    expect(request?.output_config?.format?.type).toBe('json_schema');
    expect(JSON.stringify(request?.output_config?.format?.schema)).toContain('BANK_COPY');

    const content = request?.messages[0]?.content;
    const image = Array.isArray(content) ? content.find((block) => block.type === 'image') : undefined;
    if (image?.type !== 'image' || image.source.type !== 'base64') {
      throw new Error('이미지 블록 없음');
    }
    expect(image.source.media_type).toBe('image/png');
    const sent = await sharp(Buffer.from(image.source.data, 'base64')).metadata();
    expect([sent.format, sent.width, sent.height]).toEqual(['png', 1500, 750]);
  });

  it('추출은 유형별 스키마와 null 지침이 담긴 프롬프트를 쓴다', async () => {
    const { client, provider } = setup([message(BANK_COPY)]);
    expect(await provider.extract(input, 'BANK_COPY', 1, CONTEXT)).toEqual(BANK_COPY);
    const request = client.requests[0];
    expect(request?.max_tokens).toBe(4096);
    expect(JSON.stringify(request?.system)).toContain('null로 둡니다');
    expect(JSON.stringify(request?.output_config?.format?.schema)).toContain('maskedAccountNumber');
  });

  it('프롬프트 버전을 단계별로 노출한다', () => {
    const { provider } = setup([]);
    expect(provider.model).toBe('claude-haiku-5-5');
    expect(provider.promptVersions).toEqual({ classify: 'classify-v1', extract: 'extract-v1', judge: 'judge-v1' });
  });
});

describe('llm_calls 기록과 비용', () => {
  it('성공한 호출을 토큰, 비용, 지연 시간과 함께 기록한다', async () => {
    const { store, provider } = setup([message({ type: 'CLAIM_FORM' }, { input: 2100, output: 150 })]);
    await provider.classify(input, CONTEXT);
    expect(store.records).toHaveLength(1);
    expect(store.records[0]).toMatchObject({
      documentId: 'doc-1',
      step: 'CLASSIFY',
      model: 'claude-haiku-5-5',
      promptVersion: 'classify-v1',
      inputTokens: 2100,
      outputTokens: 150,
      costUsd: costUsd(CONFIG.models.small.pricing, { inputTokens: 2100, outputTokens: 150 }),
      success: true,
    });
    expect(store.records[0]?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('평가 스크립트 호출은 문서 ID 없이 기록한다', async () => {
    const { store, provider } = setup([message({ type: 'CLAIM_FORM' })]);
    await provider.classify(input, { attempt: 1, documentId: null });
    expect(store.records[0]?.documentId).toBeNull();
  });
});

describe('형식 위반 재시도', () => {
  it('마스킹되지 않은 계좌번호는 JSON 스키마를 통과해도 Zod에서 걸려 1회 재시도한다', async () => {
    const unmasked = { ...BANK_COPY, maskedAccountNumber: '648-1234-5661' };
    const { client, store, provider } = setup([message(unmasked), message(BANK_COPY)]);

    const result = await callValidated((context) => provider.extract(input, 'BANK_COPY', 1, { ...context, documentId: 'doc-1' }), documentSchemas.BANK_COPY);

    expect(result).toEqual({ ok: true, value: BANK_COPY, attempts: 2 });
    expect(store.records.map((call) => call.success)).toEqual([false, true]);
    expect(store.records[0]?.costUsd).toBeGreaterThan(0);
    const retryText = JSON.stringify(client.requests[1]?.messages);
    expect(retryText).toContain('스키마 검증에 실패');
    expect(retryText).toContain('마스킹되지 않은 계좌번호');
  });

  it('refusal과 max_tokens 중단도 형식 위반으로 보고 재시도한다', async () => {
    const { store, provider } = setup([message('', { stopReason: 'refusal' }), message('{"type":', { stopReason: 'max_tokens' })]);
    const result = await callValidated((context) => provider.extract(input, 'BANK_COPY', 1, { ...context, documentId: null }), documentSchemas.BANK_COPY);
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(2);
    expect(store.records.map((call) => call.success)).toEqual([false, false]);
  });

  it('JSON이 아닌 응답은 형식 위반이다', async () => {
    const { provider } = setup([message('not json'), message(BANK_COPY)]);
    const result = await callValidated((context) => provider.extract(input, 'BANK_COPY', 1, { ...context, documentId: null }), documentSchemas.BANK_COPY);
    expect(result.ok && result.attempts).toBe(2);
  });
});

describe('분류 실패 분기', () => {
  it('분류가 재시도까지 스키마 위반이면 CLASSIFY_FAILED로 검수 큐에 보낸다', async () => {
    const { store, provider } = setup([message({ type: 'INVOICE' }), message({ kind: 'RECEIPT' })]);
    const result = await callValidated((context) => provider.classify(input, { ...context, documentId: 'doc-1' }), documentTypeSchema);
    expect(result.ok).toBe(false);
    expect(store.records).toHaveLength(2);
    if (!result.ok) {
      expect(classifyOutcome(result)).toEqual({ next: 'NEEDS_REVIEW', reasons: ['CLASSIFY_FAILED'] });
    }
  });
});

describe('API 오류 백오프', () => {
  it('429와 5xx는 백오프 후 재시도하고 시도마다 기록한다', async () => {
    const { client, store, sleeps, provider } = setup([apiError(429), apiError(529), message({ type: 'RECEIPT' })]);
    expect(await provider.classify(input, CONTEXT)).toBe('RECEIPT');
    expect(client.requests).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(store.records.map((call) => [call.success, call.inputTokens, call.costUsd])).toEqual([
      [false, 0, 0],
      [false, 0, 0],
      [true, 2100, expect.any(Number)],
    ]);
  });

  it('연결 오류도 재시도한다', async () => {
    const { client, provider } = setup([new Anthropic.APIConnectionError({ message: 'socket hang up' }), message({ type: 'RECEIPT' })]);
    expect(await provider.classify(input, CONTEXT)).toBe('RECEIPT');
    expect(client.requests).toHaveLength(2);
  });

  it('재시도 한도를 넘으면 마지막 오류를 던진다', async () => {
    const { client, store, sleeps, provider } = setup([apiError(429), apiError(429), apiError(429), apiError(429), message({ type: 'RECEIPT' })]);
    await expect(provider.classify(input, CONTEXT)).rejects.toBeInstanceOf(Anthropic.RateLimitError);
    expect(client.requests).toHaveLength(4);
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(store.records.every((call) => !call.success)).toBe(true);
  });

  it('400은 요청 문제이므로 재시도하지 않는다', async () => {
    const { client, sleeps, provider } = setup([apiError(400), message({ type: 'RECEIPT' })]);
    await expect(provider.classify(input, CONTEXT)).rejects.toBeInstanceOf(Anthropic.BadRequestError);
    expect(client.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('retry-after 헤더를 우선하되 30초를 넘기지 않는다', () => {
    expect(backoffMs(0, apiError(429, { 'retry-after': '3' }))).toBe(3000);
    expect(backoffMs(0, apiError(429, { 'retry-after': '120' }))).toBe(30_000);
    expect(backoffMs(6, apiError(503))).toBe(30_000);
  });
});

describe('비용 상한', () => {
  it('월 상한을 넘으면 클라이언트를 부르지 않고 BudgetExceededError를 낸다', async () => {
    const { client, store, provider } = setup([message({ type: 'RECEIPT' })], { spentBefore: 4.9999, cap: 5 });
    await expect(provider.classify(input, CONTEXT)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(client.requests).toHaveLength(0);
    expect(store.records).toHaveLength(0);
  });

  it('상한 안이면 호출하고, 누적 비용이 늘어 상한에 닿으면 다음 호출을 막는다', async () => {
    // 분류 1건 추정은 보정 출력 50토큰 기준 약 $0.0003, 첫 호출 실비 약 $0.0022가 더해지면 다음 추정이 상한을 넘음
    const { client, provider } = setup([message({ type: 'RECEIPT' }, { output: 4000 }), message({ type: 'RECEIPT' })], { spentBefore: 4.9978, cap: 5 });
    expect(await provider.classify(input, CONTEXT)).toBe('RECEIPT');
    await expect(provider.classify(input, CONTEXT)).rejects.toThrow('LLM_MONTHLY_BUDGET_USD');
    expect(client.requests).toHaveLength(1);
  });

  it('평가 1회 상한처럼 추가 상한도 함께 확인한다', async () => {
    const store = new MemoryStore();
    const runBudget: BudgetSource = { name: 'EVAL_RUN_BUDGET_USD', capUsd: 0, spentUsd: () => Promise.resolve(0) };
    const { client, provider } = setup([message({ type: 'RECEIPT' })], { budgets: [monthlyBudget(store, 5), runBudget] });
    await expect(provider.classify(input, CONTEXT)).rejects.toThrow('EVAL_RUN_BUDGET_USD');
    expect(client.requests).toHaveLength(0);
  });
});

describe('대형 모델 경로', () => {
  it('tier large는 대형 모델 ID와 대형 단가로 호출하고 기록한다', async () => {
    const { client, store, provider } = setup([message(BANK_COPY, { input: 1000, output: 100 })]);
    await provider.callStructured({
      tier: 'large',
      step: 'EXTRACT',
      promptVersion: 'arbitrate-test',
      system: 'test',
      instruction: 'test',
      request: CONFIG.requests.extract,
      schema: documentSchemas.BANK_COPY,
      input,
      context: CONTEXT,
    });
    expect(client.requests[0]?.model).toBe('claude-opus-5-5');
    expect(store.records[0]).toMatchObject({ model: 'claude-opus-5-5', costUsd: costUsd(CONFIG.models.large.pricing, { inputTokens: 1000, outputTokens: 100 }) });
  });
});

describe('불일치 필드 판정 (JUDGE)', () => {
  const JUDGE_CONTEXT = { attempt: 1, documentId: 'doc-1', candidates: ['648-****-***661', '648-****-****661'] };
  const judge = (provider: ClaudeLlmProvider) =>
    callValidated((context) => provider.judgeField(input, 'BANK_COPY', 'maskedAccountNumber', { ...JUDGE_CONTEXT, ...context }), judgeOutputSchema('BANK_COPY', 'maskedAccountNumber'));

  it('대형 모델에 필드 하나만 묻고 두 회차 값은 보내지 않으며 llm_calls에 JUDGE로 기록한다', async () => {
    const { client, store, provider } = setup([message({ value: '648-****-***661' }, { input: 2600, output: 300 })]);
    expect(await judge(provider)).toEqual({ ok: true, value: { value: '648-****-***661' }, attempts: 1 });
    const request = client.requests[0];
    expect(request?.model).toBe('claude-opus-5-5');
    expect(request?.max_tokens).toBe(CONFIG.requests.judge.maxTokens);
    const text = JSON.stringify(request?.messages);
    expect(text).toContain('maskedAccountNumber');
    expect(text).not.toContain('***661');
    expect(store.records[0]).toMatchObject({ step: 'JUDGE', model: 'claude-opus-5-5', promptVersion: 'judge-v1', success: true });
    expect(provider.promptVersions.judge).toBe('judge-v1');
    expect(provider.judgeModel).toBe('claude-opus-5-5');
  });

  it('형식 위반은 1회 재시도하고, 끝내 실패하면 판정 실패로 신뢰도 0과 1회차 값', async () => {
    const { store, provider } = setup([message({ value: '6481234661' }), message({ answer: '648-****-***661' })]);
    const result = await judge(provider);
    expect(result).toMatchObject({ ok: false, attempts: 2 });
    expect(store.records.map((call) => call.success)).toEqual([false, false]);

    const run1 = { type: 'BANK_COPY' as const, accountHolder: '임연아', maskedAccountNumber: '648-****-***661' };
    const run2 = { ...run1, maskedAccountNumber: '648-****-****661' };
    const resolved = resolveExtraction('BANK_COPY', run1, run2, [{ field: 'maskedAccountNumber', ok: result.ok, value: null, attempts: result.attempts }], { enabled: true, adoptedConfidence: 0.9 });
    expect(resolved).toMatchObject({ fields: run1, documentConfidence: 0, judged: [{ field: 'maskedAccountNumber', outcome: 'FAILED' }] });
  });

  it('월 상한을 넘으면 대형 모델을 부르지 않고 BudgetExceededError를 낸다', async () => {
    // 판정 1건 추정은 출력 2048토큰 전부로 약 $0.05라 남은 한도 $0.01에서 막힘
    const { client, store, provider } = setup([message({ value: '648-****-***661' })], { spentBefore: 4.99, cap: 5 });
    await expect(judge(provider)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(client.requests).toHaveLength(0);
    expect(store.records).toHaveLength(0);
  });

  it('추정 비용은 대형 단가와 판정 요청 설정을 쓴다', async () => {
    const { provider } = setup([]);
    const judgeCost = await provider.estimateJudgeCostUsd(input, 'BANK_COPY', 'maskedAccountNumber');
    const extractCost = await provider.estimateCallCostUsd(input, 'EXTRACT', 'BANK_COPY');
    expect(judgeCost.calibrated).toBe(judgeCost.worst);
    expect(judgeCost.calibrated).toBeGreaterThan(extractCost.worst);
  });
});
