import { describe, expect, it } from 'vitest';
import { assessQuality, gradeOf, loadQualityConfig, normalizeMetric, type QualityConfig, qualityConfigSchema, unknownQualityScore } from './quality-score';

const config: QualityConfig = {
  version: 'test',
  resizeMaxEdge: 1000,
  metrics: {
    edge: { bad: 60, good: 180, weight: 1 },
    noise: { bad: 6, good: 0, weight: 1 },
    contrast: { bad: 0.2, good: 0.6, weight: 1 },
    skew: { bad: 4, good: 0, weight: 1 },
    margin: { bad: 0, good: 0.05, weight: 0 },
  },
  grades: { good: 0.75, fair: 0.45 },
};

describe('quality-score', () => {
  it('정규화는 bad 0, good 1, 범위 밖은 잘림, 작을수록 좋은 지표도 같은 식', () => {
    expect(normalizeMetric(120, { bad: 60, good: 180 })).toBeCloseTo(0.5);
    expect(normalizeMetric(10, { bad: 60, good: 180 })).toBe(0);
    expect(normalizeMetric(500, { bad: 60, good: 180 })).toBe(1);
    expect(normalizeMetric(3, { bad: 6, good: 0 })).toBeCloseTo(0.5);
    expect(normalizeMetric(9, { bad: 6, good: 0 })).toBe(0);
  });

  it('등급 경계값은 위 등급', () => {
    expect(gradeOf(0.75, config.grades)).toBe('good');
    expect(gradeOf(0.7499, config.grades)).toBe('fair');
    expect(gradeOf(0.45, config.grades)).toBe('fair');
    expect(gradeOf(0.4499, config.grades)).toBe('poor');
  });

  it('점수는 가중 평균이고 가중치 0 지표는 영향 없음', () => {
    const best = assessQuality({ edge: 200, noise: 0, contrast: 0.7, skew: 0, margin: 0 }, config);
    expect(best.score).toBe(1);
    expect(best.grade).toBe('good');
    expect(best.components.margin).toBe(0);

    const worst = assessQuality({ edge: 30, noise: 9, contrast: 0.1, skew: 5, margin: 0.1 }, config);
    expect(worst.score).toBe(0);
    expect(worst.grade).toBe('poor');

    const half = assessQuality({ edge: 120, noise: 3, contrast: 0.4, skew: 2, margin: 0 }, config);
    expect(half.score).toBeCloseTo(0.5);
    expect(half.grade).toBe('fair');
  });

  it('품질 미상은 보통 등급 하한 점수', () => {
    expect(unknownQualityScore(config)).toBe(0.45);
    expect(gradeOf(unknownQualityScore(config), config.grades)).toBe('fair');
  });

  it('good 경계가 fair보다 작거나 가중치 합이 0이면 설정 거부', () => {
    expect(qualityConfigSchema.safeParse({ ...config, grades: { good: 0.3, fair: 0.5 } }).success).toBe(false);
    const zero = Object.fromEntries(Object.entries(config.metrics).map(([key, rule]) => [key, { ...rule, weight: 0 }]));
    expect(qualityConfigSchema.safeParse({ ...config, metrics: zero }).success).toBe(false);
  });

  it('저장소 설정 파일은 스키마를 통과', () => {
    expect(loadQualityConfig('config/quality.json').version).toMatch(/^quality-v\d+$/);
  });
});
