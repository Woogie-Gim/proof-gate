import { isDeepStrictEqual } from 'node:util';
import { documentSchemas, type DocumentType, type ExtractedDocument } from '@proofgate/schema';

// 2회 추출 일치와 null 기준 필드 신뢰도, SPEC 7.5

export const FIELD_CONFIDENCE = { AGREE: 1, DISAGREE: 0.5, NULL: 0 } as const;

function allFields(type: DocumentType): readonly string[] {
  return Object.keys(documentSchemas[type].shape).filter((key) => key !== 'type');
}

// 문서 신뢰도 계산 대상 필드, 유형별 전 필드
export const CORE_FIELDS: Record<DocumentType, readonly string[]> = {
  CLAIM_FORM: allFields('CLAIM_FORM'),
  ITEMIZED_BILL: allFields('ITEMIZED_BILL'),
  RECEIPT: allFields('RECEIPT'),
  BANK_COPY: allFields('BANK_COPY'),
};

export interface ConfidenceResult {
  fieldConfidence: Record<string, number>;
  nullFields: string[];
  documentConfidence: number;
}

export function valueOf(run: ExtractedDocument | null, key: string): unknown {
  return run === null ? null : ((run as Record<string, unknown>)[key] ?? null);
}

// 값 자체나 배열, 객체 안의 값이 하나라도 null인지
export function hasNull(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return typeof value === 'object' && Object.values(value).some(hasNull);
}

// 스키마 위반 회차는 null로 받아 모든 필드를 읽지 못한 값으로 취급
export function computeConfidence(type: DocumentType, run1: ExtractedDocument | null, run2: ExtractedDocument | null): ConfidenceResult {
  const fieldConfidence: Record<string, number> = {};
  const nullFields: string[] = [];
  for (const key of CORE_FIELDS[type]) {
    const a = valueOf(run1, key);
    const b = valueOf(run2, key);
    if (hasNull(a) || hasNull(b)) {
      fieldConfidence[key] = FIELD_CONFIDENCE.NULL;
      nullFields.push(key);
    } else {
      fieldConfidence[key] = isDeepStrictEqual(a, b) ? FIELD_CONFIDENCE.AGREE : FIELD_CONFIDENCE.DISAGREE;
    }
  }
  const documentConfidence = Math.min(...CORE_FIELDS[type].map((key) => fieldConfidence[key] ?? FIELD_CONFIDENCE.NULL));
  return { fieldConfidence, nullFields, documentConfidence };
}
