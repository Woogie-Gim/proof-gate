import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const perMTokSchema = z.number().nonnegative();

// 모델별 단가, USD / 100만 토큰. 장문맥 구간은 프롬프트 토큰이 기준을 넘으면 그 요청 전체에 적용
export const modelPricingSchema = z.object({
  inputPerMTok: perMTokSchema,
  outputPerMTok: perMTokSchema,
  longContext: z
    .object({ thresholdTokens: z.int().positive(), inputPerMTok: perMTokSchema, outputPerMTok: perMTokSchema })
    .optional(),
});

// maxTokens는 API에 보내는 안전 상한, estimateOutputTokens는 비용 추정용 실측 보정값 (SPEC 7.4)
const requestSchema = z
  .object({
    maxTokens: z.int().positive(),
    estimateOutputTokens: z.int().positive(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
  })
  .refine((request) => request.estimateOutputTokens <= request.maxTokens, { message: 'estimateOutputTokens는 maxTokens 이하' });

// 실행 전 판정 비용 추정용 단계별 문서당 회차 불일치 필드 수 (SPEC 7.4)
const judgeEstimateSchema = z.object({
  fieldsPerDocument: z.object({ '1': z.number().nonnegative(), '2': z.number().nonnegative(), '3': z.number().nonnegative() }),
  basis: z.string().optional(),
});

// apps/api/config/llm.json 형식, 모델 ID와 단가는 코드가 아니라 이 파일에서 관리
export const llmConfigFileSchema = z.object({
  models: z.object({ small: z.string().min(1), large: z.string().min(1) }),
  pricing: z.record(z.string(), modelPricingSchema),
  requests: z.object({ classify: requestSchema, extract: requestSchema, judge: requestSchema }),
  judgeEstimate: judgeEstimateSchema,
  // 보정값의 근거 메모
  outputCalibration: z.string().optional(),
  pricingSource: z.url(),
  pricingCheckedAt: z.iso.date(),
});

export type ModelPricing = z.infer<typeof modelPricingSchema>;
export type LlmRequestConfig = z.infer<typeof requestSchema>;
export type JudgeEstimateConfig = z.infer<typeof judgeEstimateSchema>;
export type ModelTier = 'small' | 'large';

export interface ResolvedModel {
  id: string;
  pricing: ModelPricing;
}

export interface LlmConfig {
  models: Record<ModelTier, ResolvedModel>;
  requests: { classify: LlmRequestConfig; extract: LlmRequestConfig; judge: LlmRequestConfig };
  judgeEstimate: JudgeEstimateConfig;
}

export interface ModelOverrides {
  small?: string | undefined;
  large?: string | undefined;
}

// 파일 설정에 환경변수 모델 ID를 덮어쓰고, 선택된 모델의 단가가 없으면 비용을 셀 수 없으므로 오류
export function resolveLlmConfig(file: z.infer<typeof llmConfigFileSchema>, overrides: ModelOverrides = {}): LlmConfig {
  const pick = (tier: ModelTier): ResolvedModel => {
    const id = overrides[tier] || file.models[tier];
    const pricing = file.pricing[id];
    if (pricing === undefined) {
      throw new Error(`모델 단가 없음: ${id} (${tier}), config/llm.json pricing에 추가`);
    }
    return { id, pricing };
  };
  return { models: { small: pick('small'), large: pick('large') }, requests: file.requests, judgeEstimate: file.judgeEstimate };
}

// 설정 파일 경로는 apps/api 기준 상대 경로 또는 절대 경로
export function loadLlmConfig(path: string, overrides: ModelOverrides = {}): LlmConfig {
  const raw: unknown = JSON.parse(readFileSync(resolve(path), 'utf8'));
  const parsed = llmConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`LLM 설정 파일 검증 실패 (${path})\n${z.prettifyError(parsed.error)}`);
  }
  return resolveLlmConfig(parsed.data, overrides);
}
