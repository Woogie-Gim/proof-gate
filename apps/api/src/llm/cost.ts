import type { ModelPricing } from './llm-config';

const PER_MTOK = 1_000_000;
// 이미지 시각 토큰 패치 크기(px), 토큰 수 = ceil(w/28) x ceil(h/28)
const IMAGE_PATCH_PX = 28;

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

// 소수 6자리 USD, llm_calls.cost_usd 정밀도에 맞춤
export function roundUsd(value: number): number {
  return Math.round(value * PER_MTOK) / PER_MTOK;
}

// 프롬프트 토큰이 장문맥 기준을 넘으면 그 요청 전체를 장문맥 단가로 계산
function ratesFor(pricing: ModelPricing, inputTokens: number): { input: number; output: number } {
  const long = pricing.longContext;
  if (long !== undefined && inputTokens > long.thresholdTokens) {
    return { input: long.inputPerMTok, output: long.outputPerMTok };
  }
  return { input: pricing.inputPerMTok, output: pricing.outputPerMTok };
}

// 응답 usage와 단가로 계산한 요청 1건의 실제 비용
export function costUsd(pricing: ModelPricing, usage: TokenUsage): number {
  const rates = ratesFor(pricing, usage.inputTokens);
  return roundUsd((usage.inputTokens * rates.input + usage.outputTokens * rates.output) / PER_MTOK);
}

export function imageTokens(width: number, height: number): number {
  return Math.ceil(width / IMAGE_PATCH_PX) * Math.ceil(height / IMAGE_PATCH_PX);
}

// 텍스트 토큰 상한 추정, 한글은 글자당 1토큰 안팎이므로 글자 수를 상한으로 씀
export function textTokenUpperBound(text: string): number {
  return text.length;
}

export interface CallEstimateInput {
  imageWidth: number;
  imageHeight: number;
  promptTokens: number;
  maxTokens: number;
}

// 호출 전 상한 확인용 최대 비용, 출력은 max_tokens 전부를 쓴다고 가정
export function estimateMaxCost(pricing: ModelPricing, input: CallEstimateInput): number {
  const inputTokens = imageTokens(input.imageWidth, input.imageHeight) + input.promptTokens;
  return costUsd(pricing, { inputTokens, outputTokens: input.maxTokens });
}
