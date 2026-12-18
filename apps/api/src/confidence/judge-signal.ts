import { isDeepStrictEqual } from 'node:util';
import { sameValue } from '@proofgate/eval';
import type { DocumentType, ExtractedDocument } from '@proofgate/schema';
import { CORE_FIELDS, computeConfidence, FIELD_CONFIDENCE } from './field-confidence';

// 회차 불일치 필드의 대형 모델 판정 신호, SPEC 7.5

// 판정 1건, 형식 위반으로 끝내 실패하면 ok false와 value null
export interface FieldJudgment {
  field: string;
  ok: boolean;
  value: unknown;
  attempts: number;
}

export interface JudgeSettings {
  enabled: boolean;
  // 판정이 한 회차 값과 같아 채택한 필드의 신뢰도
  adoptedConfidence: number;
}

// ADOPTED_RUN1, ADOPTED_RUN2는 그 회차 값 채택, REJECTED는 두 값과 모두 다름, FAILED는 판정 형식 위반, PENDING은 판정 결과 없음
export type JudgeOutcome = 'ADOPTED_RUN1' | 'ADOPTED_RUN2' | 'REJECTED' | 'FAILED' | 'PENDING';

export interface ResolvedExtraction {
  // 규칙 판정에 쓰는 채택 값, 1회차 우선이고 판정이 2회차를 고른 필드만 2회차 값
  fields: ExtractedDocument | null;
  fieldConfidence: Record<string, number>;
  nullFields: string[];
  documentConfidence: number;
  judged: { field: string; outcome: JudgeOutcome }[];
}

function valueOf(run: ExtractedDocument | null, key: string): unknown {
  return run === null ? null : ((run as Record<string, unknown>)[key] ?? null);
}

// 판정 대상: 두 회차가 모두 스키마를 통과하고 둘 다 값이 있지만 서로 다른 필드 (computeConfidence의 0.5 조건과 같음)
export function selectJudgeTargets(type: DocumentType, run1: ExtractedDocument | null, run2: ExtractedDocument | null): string[] {
  if (run1 === null || run2 === null) return [];
  return CORE_FIELDS[type].filter((key) => {
    const a = valueOf(run1, key);
    const b = valueOf(run2, key);
    return a !== null && b !== null && !isDeepStrictEqual(a, b);
  });
}

// 판정 값이 어느 회차와 같은지, 비교는 평가와 같은 규칙(문자열 앞뒤 공백 무시, 배열은 깊게)
export function classifyJudgment(run1Value: unknown, run2Value: unknown, judgment: FieldJudgment | undefined): JudgeOutcome {
  if (judgment === undefined) return 'PENDING';
  if (!judgment.ok) return 'FAILED';
  if (judgment.value !== null && sameValue(run1Value, judgment.value)) return 'ADOPTED_RUN1';
  if (judgment.value !== null && sameValue(run2Value, judgment.value)) return 'ADOPTED_RUN2';
  return 'REJECTED';
}

// 채택 필드는 adoptedConfidence, 불채택과 실패는 0(null과 같은 수준, 값은 1회차 유지), 판정 꺼짐이나 결과 없음은 기존 0.5
function confidenceOf(outcome: JudgeOutcome, settings: JudgeSettings): number {
  if (!settings.enabled) return FIELD_CONFIDENCE.DISAGREE;
  switch (outcome) {
    case 'ADOPTED_RUN1':
    case 'ADOPTED_RUN2':
      return settings.adoptedConfidence;
    case 'REJECTED':
    case 'FAILED':
      return FIELD_CONFIDENCE.NULL;
    case 'PENDING':
      return FIELD_CONFIDENCE.DISAGREE;
  }
}

// 두 회차와 판정 결과로 채택 값과 필드, 문서 신뢰도 결합. 문서 신뢰도는 핵심 필드 신뢰도의 최솟값
export function resolveExtraction(
  type: DocumentType,
  run1: ExtractedDocument | null,
  run2: ExtractedDocument | null,
  judgments: readonly FieldJudgment[],
  settings: JudgeSettings,
): ResolvedExtraction {
  const base = computeConfidence(type, run1, run2);
  const fieldConfidence = { ...base.fieldConfidence };
  const adopted: Record<string, unknown> | null = run1 !== null ? { ...run1 } : run2 !== null ? { ...run2 } : null;
  const judged: ResolvedExtraction['judged'] = [];

  for (const field of selectJudgeTargets(type, run1, run2)) {
    const outcome = settings.enabled ? classifyJudgment(valueOf(run1, field), valueOf(run2, field), judgments.find((j) => j.field === field)) : 'PENDING';
    fieldConfidence[field] = confidenceOf(outcome, settings);
    if (outcome === 'ADOPTED_RUN2' && adopted !== null) adopted[field] = valueOf(run2, field);
    if (settings.enabled) judged.push({ field, outcome });
  }

  const documentConfidence = Math.min(...CORE_FIELDS[type].map((key) => fieldConfidence[key] ?? FIELD_CONFIDENCE.NULL));
  return { fields: adopted as ExtractedDocument | null, fieldConfidence, nullFields: base.nullFields, documentConfidence, judged };
}
