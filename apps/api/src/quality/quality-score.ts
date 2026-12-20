import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { ImageMetrics } from './image-metrics';

// 지표를 품질 점수와 등급으로 결합 (SPEC 7.10)

export const QUALITY_METRICS = ['edge', 'noise', 'contrast', 'skew', 'margin'] as const satisfies readonly (keyof ImageMetrics)[];
export type QualityMetric = (typeof QUALITY_METRICS)[number];

export const QUALITY_GRADES = ['good', 'fair', 'poor'] as const;
export type QualityGrade = (typeof QUALITY_GRADES)[number];

// bad에서 0, good에서 1, 작을수록 좋은 지표는 bad가 good보다 큼
const normalizationSchema = z
  .object({ bad: z.number(), good: z.number(), weight: z.number().nonnegative() })
  .refine((rule) => rule.bad !== rule.good, { message: 'bad와 good은 달라야 함' });

// apps/api/config/quality.json 형식
export const qualityConfigSchema = z
  .object({
    version: z.string().min(1),
    resizeMaxEdge: z.int().positive(),
    metrics: z.object({ edge: normalizationSchema, noise: normalizationSchema, contrast: normalizationSchema, skew: normalizationSchema, margin: normalizationSchema }),
    grades: z.object({ good: z.number().min(0).max(1), fair: z.number().min(0).max(1) }),
    // 경계와 기준의 근거 메모
    basis: z.string().optional(),
  })
  .refine((config) => config.grades.good >= config.grades.fair, { message: 'grades.good은 grades.fair 이상' })
  .refine((config) => QUALITY_METRICS.some((metric) => config.metrics[metric].weight > 0), { message: '가중치 합이 0' });

export type QualityConfig = z.infer<typeof qualityConfigSchema>;

export interface QualityAssessment {
  score: number;
  grade: QualityGrade;
  // 지표별 0~1 정규화 값
  components: Record<QualityMetric, number>;
}

export function normalizeMetric(value: number, rule: { bad: number; good: number }): number {
  const ratio = (value - rule.bad) / (rule.good - rule.bad);
  return Math.min(1, Math.max(0, ratio));
}

export function gradeOf(score: number, grades: QualityConfig['grades']): QualityGrade {
  if (score >= grades.good) return 'good';
  if (score >= grades.fair) return 'fair';
  return 'poor';
}

// 정규화 값의 가중 평균
export function assessQuality(metrics: ImageMetrics, config: QualityConfig): QualityAssessment {
  let weighted = 0;
  let weights = 0;
  const components = {} as Record<QualityMetric, number>;
  for (const metric of QUALITY_METRICS) {
    const rule = config.metrics[metric];
    const component = normalizeMetric(metrics[metric], rule);
    components[metric] = component;
    weighted += component * rule.weight;
    weights += rule.weight;
  }
  const score = weighted / weights;
  return { score, grade: gradeOf(score, config.grades), components };
}

// 품질을 모를 때(이미지가 아닌 입력, 이전 문서) 쓰는 보수 점수, 보통 등급의 하한
export function unknownQualityScore(config: QualityConfig): number {
  return config.grades.fair;
}

// 설정 파일 경로는 apps/api 기준 상대 경로 또는 절대 경로
export function loadQualityConfig(path: string): QualityConfig {
  const raw: unknown = JSON.parse(readFileSync(resolve(path), 'utf8'));
  const parsed = qualityConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`품질 설정 파일 검증 실패 (${path})\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
