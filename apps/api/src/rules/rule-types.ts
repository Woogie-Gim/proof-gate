import type { DocumentType, ExtractedDocument } from '@proofgate/schema';

// 규칙 엔진 입력과 결과, SPEC 4.1

export const RULE_IDS = ['R-01', 'R-02', 'R-03', 'R-04', 'R-05', 'R-06', 'R-07', 'R-08', 'R-09'] as const;
export type RuleId = (typeof RULE_IDS)[number];

// 규칙 판정 대상 문서, 분류 실패 문서는 type과 fields가 null
export type RuleDocument = {
  documentId: string;
  claimId: string;
  fileHash: string;
  type: DocumentType | null;
  // 1회차 추출값, 1회차가 스키마 위반이면 2회차, 둘 다 위반이면 null
  fields: ExtractedDocument | null;
};

export type ClaimRuleInput = {
  // 검증할 claim의 전 문서
  documents: readonly RuleDocument[];
  // R-03 비교용, 이 claim보다 먼저 만들어진 다른 claim의 문서
  priorDocuments: readonly RuleDocument[];
};

export type RuleConfig = {
  claimDeadlineYears: number;
  autoApproveLimit: number;
};

export type EvidenceValue = string | number | null;

// 판정에 쓴 문서와 필드, 다른 claim 문서는 claimId를 함께 남김
export type Evidence = {
  documentId: string;
  claimId?: string;
  type: DocumentType | null;
  field: string;
  value: EvidenceValue;
};

export type RuleDetail = Record<string, string | number | boolean | null | string[]>;

export type RuleCheck = {
  ruleId: RuleId;
  // 필요한 서류나 값이 없어 판정하지 못하면 false, 이때 passed는 true
  applicable: boolean;
  passed: boolean;
  // 위반 세부 사유, 통과와 판정 불가는 null
  code: string | null;
  evidence: Evidence[];
  // 이 결과를 기록할 문서
  targets: string[];
  detail: RuleDetail;
};

export type RuleFn = (input: ClaimRuleInput, config: RuleConfig) => RuleCheck;

export type FieldsOf<T extends DocumentType> = Extract<ExtractedDocument, { type: T }>;

export type Picked<T extends DocumentType> = { doc: RuleDocument; fields: FieldsOf<T> };

function isFieldsOf<T extends DocumentType>(fields: ExtractedDocument | null, type: T): fields is FieldsOf<T> {
  return fields?.type === type;
}

// 유형별 규칙 값 문서, 같은 유형이 여럿이면 추출값이 있는 첫 문서
export function pickDocument<T extends DocumentType>(docs: readonly RuleDocument[], type: T): Picked<T> | undefined {
  for (const doc of docs) {
    if (doc.type === type && isFieldsOf(doc.fields, type)) {
      return { doc, fields: doc.fields };
    }
  }
  return undefined;
}

// 기록 대상 문서 ID, 지정 유형이 없으면 유형이 정해진 전 문서
export function targetsOf(docs: readonly RuleDocument[], types?: readonly DocumentType[]): string[] {
  return docs
    .filter((doc) => doc.type !== null && (types === undefined || types.includes(doc.type)))
    .map((doc) => doc.documentId);
}

export function evidenceOf(picked: { doc: RuleDocument }, field: string, value: EvidenceValue): Evidence {
  return { documentId: picked.doc.documentId, type: picked.doc.type, field, value };
}

export function notApplicable(ruleId: RuleId, targets: string[], detail: RuleDetail): RuleCheck {
  return { ruleId, applicable: false, passed: true, code: null, evidence: [], targets, detail };
}
