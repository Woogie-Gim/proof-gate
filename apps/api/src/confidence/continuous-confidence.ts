import type { DocumentType, ExtractedDocument } from '@proofgate/schema';
import type { QualityGrade } from '../quality/quality-score';
import { type ConfidenceConfig, type FieldGroup, fieldGroupOf } from './confidence-config';
import { CORE_FIELDS, FIELD_CONFIDENCE } from './field-confidence';
import { findFormatViolations, type FormatViolation } from './format-check';
import { type FieldJudgment, type JudgeSettings, type ResolvedExtraction, resolveExtraction } from './judge-signal';

// 두 회차, 판정, 이미지 품질, 형식 검사를 연속 신뢰도로 결합 (SPEC 7.5)

// agree 두 회차 일치, adopted 판정 채택, pending 판정 없음(0.5 고정), none 기본값 0
export type ConfidenceSource = 'agree' | 'adopted' | 'pending' | 'none';

export interface QualityInput {
  score: number;
  grade: QualityGrade;
  // false면 품질 결과가 없어 보통 등급 하한으로 대신한 값
  known: boolean;
}

export interface FieldDetail {
  source: ConfidenceSource;
  group: FieldGroup;
  base: number;
  confidence: number;
}

export interface ResolvedContinuous extends ResolvedExtraction {
  fieldDetails: Record<string, FieldDetail>;
  formatViolations: FormatViolation[];
  quality: QualityInput;
}

function sourceOf(field: string, base: number, judged: ResolvedExtraction['judged']): ConfidenceSource {
  if (base === FIELD_CONFIDENCE.NULL) return 'none';
  const outcome = judged.find((item) => item.field === field)?.outcome;
  if (outcome === 'ADOPTED_RUN1' || outcome === 'ADOPTED_RUN2') return 'adopted';
  if (base === FIELD_CONFIDENCE.AGREE) return 'agree';
  return 'pending';
}

// 필드 하나의 연속 신뢰도, 기본값 0과 판정 없음은 품질로 조정하지 않음
export function fieldConfidenceOf(source: ConfidenceSource, group: FieldGroup, base: number, quality: QualityInput, config: ConfidenceConfig): number {
  if (source === 'none' || source === 'pending') return base;
  const weight = config.qualityWeights[source][group];
  let confidence = base * (1 - weight * (1 - quality.score));
  if (quality.grade === 'poor') {
    const cap = source === 'adopted' ? config.poorAdoptedCap[group] : (config.poorAgreeCap?.[group] ?? 1);
    confidence = Math.min(confidence, cap);
  }
  return Math.min(1, Math.max(0, confidence));
}

export function documentConfidenceOf(fieldConfidences: readonly number[], quality: QualityInput, config: ConfidenceConfig): number {
  const minimum = Math.min(...fieldConfidences);
  return minimum * (1 - config.documentQualityWeight * (1 - quality.score));
}

export function resolveContinuous(
  type: DocumentType,
  run1: ExtractedDocument | null,
  run2: ExtractedDocument | null,
  judgments: readonly FieldJudgment[],
  settings: JudgeSettings,
  quality: QualityInput,
  config: ConfidenceConfig,
): ResolvedContinuous {
  const resolved = resolveExtraction(type, run1, run2, judgments, settings);
  const formatViolations = findFormatViolations(type, resolved.fields, config.formats);
  const violated = new Set(formatViolations.map((violation) => violation.field));
  const fieldConfidence: Record<string, number> = {};
  const fieldDetails: Record<string, FieldDetail> = {};

  for (const field of CORE_FIELDS[type]) {
    const base = resolved.fieldConfidence[field] ?? FIELD_CONFIDENCE.NULL;
    const source = sourceOf(field, base, resolved.judged);
    const group = fieldGroupOf(field, config);
    const confidence = violated.has(field) ? 0 : fieldConfidenceOf(source, group, base, quality, config);
    fieldConfidence[field] = confidence;
    fieldDetails[field] = { source, group, base, confidence };
  }

  const documentConfidence = documentConfidenceOf(CORE_FIELDS[type].map((field) => fieldConfidence[field] ?? 0), quality, config);
  return { ...resolved, fieldConfidence, documentConfidence, fieldDetails, formatViolations, quality };
}

// QUALITY 단계 결과를 결합 입력으로, 결과가 없거나 실패면 보통 등급 하한 점수로 대신 (SPEC 7.10)
export function qualityInputOf(result: { ok: true; score: number; grade: QualityGrade } | { ok: false } | null, unknownScore: number): QualityInput {
  if (result === null || !result.ok) return { score: unknownScore, grade: 'fair', known: false };
  return { score: result.score, grade: result.grade, known: true };
}
