import Anthropic, { APIError } from '@anthropic-ai/sdk';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema';
import { documentSchemas, type DocumentType, documentTypeSchema } from '@proofgate/schema';
import { z } from 'zod';
import { assertWithinBudget } from './budget-guard';
import { costUsd, estimateMaxCost, textTokenUpperBound } from './cost';
import { prepareImage } from './image-input';
import { ModelOutputFailure } from './llm-call';
import type { LlmCallStore, LlmStep } from './llm-call-ledger';
import type { LlmConfig, LlmRequestConfig, ModelTier } from './llm-config';
import type { CallContext, CallTarget, JudgeContext, LlmInput, LlmProvider } from './llm.types';
import { CLASSIFY_PROMPT_V1 } from './prompts/classify.v1';
import { EXTRACT_PROMPT_V1, retryFeedback } from './prompts/extract.v1';
import { JUDGE_PROMPT_V1, judgeOutputSchema } from './prompts/judge.v1';

// SDK client.messages 중 이 제공자가 쓰는 부분, 테스트는 가짜 구현으로 대체
export interface MessagesClient {
  create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
}

// 호출 전에 확인할 비용 상한, 월 상한과 평가 1회 상한
export interface BudgetSource {
  name: string;
  capUsd: number;
  spentUsd(now: Date): Promise<number>;
}

export interface ClaudeProviderOptions {
  client: MessagesClient;
  store: LlmCallStore;
  config: LlmConfig;
  imageMaxEdge: number;
  maxApiRetries: number;
  budgets: BudgetSource[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface StructuredRequest {
  tier: ModelTier;
  step: LlmStep;
  promptVersion: string;
  system: string;
  instruction: string;
  request: LlmRequestConfig;
  schema: z.ZodType;
  input: LlmInput;
  context: CallContext & CallTarget;
}

// 호출 1건 추정 비용, calibrated는 보정 출력 토큰, worst는 max_tokens 전부
export interface CallCostEstimate {
  calibrated: number;
  worst: number;
}

const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

// 분류 응답 객체, 구조화 출력은 최상위가 객체여야 하므로 유형을 type 필드로 감쌈
const classifyOutputSchema = z.object({ type: documentTypeSchema });

// Zod 스키마를 구조화 출력용 JSON 스키마로 변환, 표현되지 않는 제약은 SDK 변환이 설명으로 옮김
export function outputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return transformJSONSchema(z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' }));
}

// 429, 5xx, 연결 오류만 재시도, 그 밖의 4xx는 요청을 고쳐야 하므로 재시도하지 않음
export function isRetryableApiError(error: unknown): boolean {
  if (error instanceof Anthropic.APIConnectionError || error instanceof Anthropic.RateLimitError) {
    return true;
  }
  return error instanceof Anthropic.APIError && typeof error.status === 'number' && error.status >= 500;
}

// retry-after 헤더(초)가 있으면 우선, 없으면 1초부터 2배씩, 최대 30초
export function backoffMs(retryIndex: number, error: unknown): number {
  const header = retryAfterHeader(error);
  const retryAfterSec = header === null || header === undefined ? Number.NaN : Number(header);
  const delay = Number.isFinite(retryAfterSec) && retryAfterSec >= 0 ? retryAfterSec * 1000 : BACKOFF_BASE_MS * 2 ** retryIndex;
  return Math.min(delay, BACKOFF_MAX_MS);
}

// instanceof 좁히기는 제네릭 인자를 any로 채우므로 헤더를 unknown으로 받아 다시 좁힘
function retryAfterHeader(error: unknown): string | null {
  if (!(error instanceof APIError)) {
    return null;
  }
  const headers: unknown = error.headers;
  return headers instanceof Headers ? headers.get('retry-after') : null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// MOCK_LLM=false 제공자, Anthropic SDK로 분류와 추출 (SPEC 7.4)
// 시도마다 llm_calls에 기록하고, 호출 전에 비용 상한을 확인하며, 출력은 호출자가 Zod로 다시 검증
export class ClaudeLlmProvider implements LlmProvider {
  readonly model: string;
  readonly promptVersions = { classify: CLASSIFY_PROMPT_V1.version, extract: EXTRACT_PROMPT_V1.version, judge: JUDGE_PROMPT_V1.version };
  readonly judgeModel: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;

  constructor(private readonly options: ClaudeProviderOptions) {
    this.model = options.config.models.small.id;
    this.judgeModel = options.config.models.large.id;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => new Date());
  }

  // 분류 응답 { type }에서 유형 값만 돌려줌, 형식이 틀리면 그대로 돌려 Zod 검증에서 걸리게 함
  async classify(input: LlmInput, context: CallContext & CallTarget): Promise<unknown> {
    const output = await this.callStructured(this.smallRequest('CLASSIFY', input, context));
    if (output instanceof ModelOutputFailure) {
      return output;
    }
    const parsed = classifyOutputSchema.safeParse(output);
    return parsed.success ? parsed.data.type : output;
  }

  // 회차 번호는 요청에 쓰지 않음, 같은 입력을 독립 호출해 회차 간 일치로 신뢰도 산출
  extract(input: LlmInput, type: DocumentType, _runNo: number, context: CallContext & CallTarget): Promise<unknown> {
    return this.callStructured(this.smallRequest('EXTRACT', input, context, type));
  }

  // 대형 모델로 필드 하나 재판독, 두 회차 값(context.candidates)은 요청에 넣지 않음 (SPEC 7.5)
  judgeField(input: LlmInput, type: DocumentType, field: string, context: JudgeContext): Promise<unknown> {
    return this.callStructured(this.judgeRequest(input, type, field, { attempt: context.attempt, documentId: context.documentId, ...(context.feedback === undefined ? {} : { feedback: context.feedback }) }));
  }

  // 판정 시도 1회의 추정 비용, 실모델 검증 스크립트의 실행 전 표시용
  async estimateJudgeCostUsd(input: LlmInput, type: DocumentType, field: string): Promise<CallCostEstimate> {
    return (await this.prepare(this.judgeRequest(input, type, field, { attempt: 1, documentId: null }))).costs;
  }

  private judgeRequest(input: LlmInput, type: DocumentType, field: string, context: CallContext & CallTarget): StructuredRequest {
    return {
      tier: 'large',
      step: 'JUDGE',
      promptVersion: JUDGE_PROMPT_V1.version,
      system: JUDGE_PROMPT_V1.system,
      instruction: JUDGE_PROMPT_V1.instruction(type, field),
      request: this.options.config.requests.judge,
      schema: judgeOutputSchema(type, field),
      input,
      context,
    };
  }

  // 호출하지 않고 시도 1회의 추정 비용만 계산, 기준은 보정 출력 토큰, 최악은 max_tokens 전부 (SPEC 7.4)
  async estimateCallCostUsd(input: LlmInput, step: LlmStep, type?: DocumentType): Promise<CallCostEstimate> {
    return (await this.prepare(this.smallRequest(step, input, { attempt: 1, documentId: null }, type))).costs;
  }

  // 소형 모델 분류, 추출 요청 구성
  private smallRequest(step: LlmStep, input: LlmInput, context: CallContext & CallTarget, type?: DocumentType): StructuredRequest {
    if (step === 'CLASSIFY') {
      return {
        tier: 'small',
        step,
        promptVersion: CLASSIFY_PROMPT_V1.version,
        system: CLASSIFY_PROMPT_V1.system,
        instruction: CLASSIFY_PROMPT_V1.instruction,
        request: this.options.config.requests.classify,
        schema: classifyOutputSchema,
        input,
        context,
      };
    }
    if (type === undefined) {
      throw new Error('추출 요청에 문서 유형 필요');
    }
    return {
      tier: 'small',
      step,
      promptVersion: EXTRACT_PROMPT_V1.version,
      system: EXTRACT_PROMPT_V1.system,
      instruction: EXTRACT_PROMPT_V1.instruction(type),
      request: this.options.config.requests.extract,
      schema: documentSchemas[type],
      input,
      context,
    };
  }

  // 구조화 출력 호출 1회(형식 시도 1회), API 오류는 백오프 재시도. 대형 모델 경로도 이 메서드로 호출
  async callStructured(request: StructuredRequest): Promise<unknown> {
    const { model, params, estimate } = await this.prepare(request);
    const base = { documentId: request.context.documentId, step: request.step, model: model.id, promptVersion: request.promptVersion };

    for (let retry = 0; ; retry++) {
      await this.assertBudgets(estimate);
      const started = performance.now();
      try {
        const message = await this.options.client.create(params);
        const latencyMs = Math.round(performance.now() - started);
        const usage = { inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens };
        const output = interpretMessage(message);
        const success = !(output instanceof ModelOutputFailure) && request.schema.safeParse(output).success;
        await this.options.store.record({ ...base, ...usage, costUsd: costUsd(model.pricing, usage), latencyMs, success });
        return output;
      } catch (error) {
        const latencyMs = Math.round(performance.now() - started);
        await this.options.store.record({ ...base, inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs, success: false });
        if (!isRetryableApiError(error) || retry >= this.options.maxApiRetries) {
          throw error;
        }
        await this.sleep(backoffMs(retry, error));
      }
    }
  }

  // 이미지 축소, 구조화 출력 스키마, 요청 본문과 최대 추정 비용 구성
  private async prepare(request: StructuredRequest) {
    const model = this.options.config.models[request.tier];
    const image = await prepareImage(request.input.bytes, request.input.mimeType, this.options.imageMaxEdge);
    const jsonSchema = outputJsonSchema(request.schema);
    const text = request.context.feedback === undefined
      ? request.instruction
      : `${request.instruction}\n\n${retryFeedback(request.context.feedback)}`;
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: model.id,
      max_tokens: request.request.maxTokens,
      system: request.system,
      output_config: { effort: request.request.effort, format: { type: 'json_schema', schema: jsonSchema } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.png.toString('base64') } },
            { type: 'text', text },
          ],
        },
      ],
    };
    const base = {
      imageWidth: image.width,
      imageHeight: image.height,
      promptTokens: textTokenUpperBound(request.system + text + JSON.stringify(jsonSchema)),
    };
    const costs: CallCostEstimate = {
      calibrated: estimateMaxCost(model.pricing, { ...base, outputTokens: request.request.estimateOutputTokens }),
      worst: estimateMaxCost(model.pricing, { ...base, outputTokens: request.request.maxTokens }),
    };
    // 호출 전 상한 확인은 보정 추정 기준, 초과 폭은 호출 1건의 최악과 보정 차이 이내
    return { model, params, estimate: costs.calibrated, costs };
  }

  private async assertBudgets(estimateUsd: number): Promise<void> {
    const now = this.now();
    for (const budget of this.options.budgets) {
      assertWithinBudget({ spentUsd: await budget.spentUsd(now), estimateUsd, capUsd: budget.capUsd, capName: budget.name });
    }
  }
}

// 응답에서 JSON 출력 꺼내기, 끝까지 생성되지 않았거나 파싱되지 않으면 형식 위반
export function interpretMessage(message: Anthropic.Message): unknown {
  if (message.stop_reason === 'refusal') {
    return new ModelOutputFailure('모델이 응답을 거절함 (stop_reason refusal)');
  }
  if (message.stop_reason === 'max_tokens') {
    return new ModelOutputFailure('max_tokens에 닿아 출력이 잘림');
  }
  const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return new ModelOutputFailure('응답이 JSON으로 파싱되지 않음');
  }
}
