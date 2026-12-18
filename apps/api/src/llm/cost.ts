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
  // 추정에 가정하는 출력 토큰, 기준 추정은 보정값(estimateOutputTokens), 최악 추정은 max_tokens
  outputTokens: number;
}

// 호출 1건의 추정 비용, 입력은 이미지 시각 토큰과 프롬프트 토큰 상한
export function estimateMaxCost(pricing: ModelPricing, input: CallEstimateInput): number {
  const inputTokens = imageTokens(input.imageWidth, input.imageHeight) + input.promptTokens;
  return costUsd(pricing, { inputTokens, outputTokens: input.outputTokens });
}

// 오름차순 정렬 후 최근접 순위 분위수, 표본이 없으면 0
export function quantile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0;
}

export interface OutputTokenStats {
  calls: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export function outputTokenStats(values: readonly number[]): OutputTokenStats {
  const mean = values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
  return {
    calls: values.length,
    mean: Math.round(mean),
    p50: quantile(values, 0.5),
    p95: quantile(values, 0.95),
    p99: quantile(values, 0.99),
    max: values.length === 0 ? 0 : Math.max(...values),
  };
}

const CALIBRATION_MARGIN = 1.5;
const CALIBRATION_STEP = 50;

// 추정용 출력 토큰 보정값, p95 x 1.5를 50 단위로 올림하고 최소 50 (SPEC 7.4)
export function calibratedOutputTokens(values: readonly number[]): number {
  const raw = quantile(values, 0.95) * CALIBRATION_MARGIN;
  return Math.max(CALIBRATION_STEP, Math.ceil(raw / CALIBRATION_STEP) * CALIBRATION_STEP);
}
