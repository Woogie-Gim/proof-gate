import { describe, expect, it } from 'vitest';
import { calibratedOutputTokens, costUsd, estimateMaxCost, imageTokens, outputTokenStats, quantile, roundUsd } from './cost';
import type { ModelPricing } from './llm-config';

const HAIKU: ModelPricing = {
  inputPerMTok: 0.1,
  outputPerMTok: 0.5,
  longContext: { thresholdTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 },
};
const OPUS: ModelPricing = { inputPerMTok: 4, outputPerMTok: 20 };

describe('costUsd', () => {
  it('입력과 출력 토큰에 단가를 곱한다', () => {
    expect(costUsd(HAIKU, { inputTokens: 2052, outputTokens: 300 })).toBeCloseTo(0.000355, 6);
    expect(costUsd(OPUS, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(24);
  });

  it('프롬프트가 장문맥 기준을 넘으면 요청 전체를 장문맥 단가로 계산한다', () => {
    expect(costUsd(HAIKU, { inputTokens: 100_000, outputTokens: 0 })).toBe(0.01);
    expect(costUsd(HAIKU, { inputTokens: 200_000, outputTokens: 1000 })).toBe(0.1025);
  });

  it('장문맥 구간이 없는 모델은 항상 기본 단가다', () => {
    expect(costUsd(OPUS, { inputTokens: 200_000, outputTokens: 0 })).toBe(0.8);
  });

  it('토큰이 없으면 0이다', () => {
    expect(costUsd(HAIKU, { inputTokens: 0, outputTokens: 0 })).toBe(0);
  });
});

describe('imageTokens', () => {
  it('28px 패치 단위로 올림한다', () => {
    expect(imageTokens(1061, 1500)).toBe(38 * 54);
    expect(imageTokens(28, 28)).toBe(1);
    expect(imageTokens(29, 28)).toBe(2);
  });
});

describe('estimateMaxCost', () => {
  it('이미지와 프롬프트 토큰 입력 비용에 가정한 출력 토큰 비용을 더한다', () => {
    const estimate = estimateMaxCost(HAIKU, { imageWidth: 1061, imageHeight: 1500, promptTokens: 948, outputTokens: 4096 });
    expect(estimate).toBe(roundUsd((3000 * 0.1 + 4096 * 0.5) / 1_000_000));
  });

  it('실제 사용량이 가정 이하이면 실제 비용은 추정 이하다', () => {
    const estimate = estimateMaxCost(HAIKU, { imageWidth: 1061, imageHeight: 1500, promptTokens: 948, outputTokens: 4096 });
    expect(costUsd(HAIKU, { inputTokens: 2900, outputTokens: 4000 })).toBeLessThanOrEqual(estimate);
  });
});

describe('quantile, outputTokenStats', () => {
  it('최근접 순위 분위수를 쓴다', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(quantile(values, 0.5)).toBe(50);
    expect(quantile(values, 0.95)).toBe(95);
    expect(quantile([3, 1, 2], 1)).toBe(3);
    expect(quantile([], 0.95)).toBe(0);
  });

  it('평균, 분위수, 최대를 함께 낸다', () => {
    expect(outputTokenStats([10, 20, 30, 1000])).toEqual({ calls: 4, mean: 265, p50: 20, p95: 1000, p99: 1000, max: 1000 });
  });
});

describe('calibratedOutputTokens', () => {
  it('p95 x 1.5를 50 단위로 올림한다', () => {
    const extract = [...Array.from({ length: 95 }, () => 100), ...Array.from({ length: 5 }, () => 1754)];
    expect(calibratedOutputTokens(extract)).toBe(150);
    expect(calibratedOutputTokens(Array.from({ length: 100 }, () => 127))).toBe(200);
  });

  it('최소 50이다', () => {
    expect(calibratedOutputTokens([16, 20])).toBe(50);
    expect(calibratedOutputTokens([])).toBe(50);
  });
});
