import type { DocumentType } from '@proofgate/schema';
import { type ClaimRuleInput, type Evidence, type RuleCheck, targetsOf } from './rule-types';

export const REQUIRED_TYPES = ['CLAIM_FORM', 'ITEMIZED_BILL', 'RECEIPT'] as const satisfies readonly DocumentType[];

// R-02 청구서, 세부내역서, 영수증이 각 1건인지
// 분류 실패 문서가 있으면 빠진 서류가 그 문서일 수 있어 검수, 없으면 보완 요청 후보
// 같은 유형이 2건 이상이면 오분류 의심으로 위반
export function checkRequiredDocuments(input: ClaimRuleInput): RuleCheck {
  const typed = input.documents.filter((doc) => doc.type !== null);
  const unclassifiedCount = input.documents.length - typed.length;
  const countOf = (type: DocumentType) => typed.filter((doc) => doc.type === type).length;

  const missingTypes = REQUIRED_TYPES.filter((type) => countOf(type) === 0);
  const duplicatedTypes = [...new Set(typed.map((doc) => doc.type))]
    .filter((type): type is DocumentType => type !== null && countOf(type) > 1);
  const evidence: Evidence[] = typed
    .filter((doc) => doc.type !== null && duplicatedTypes.includes(doc.type))
    .map((doc) => ({ documentId: doc.documentId, type: doc.type, field: 'type', value: doc.type }));

  const missing = missingTypes.length > 0;
  const conflict = duplicatedTypes.length > 0;
  const cause = missing ? (unclassifiedCount > 0 ? 'UNCLASSIFIED_PRESENT' : 'NOT_SUBMITTED') : conflict ? 'TYPE_CONFLICT' : null;
  const followUp = cause === null ? null : cause === 'NOT_SUBMITTED' ? 'REQUEST_INFO' : 'REVIEW';

  return {
    ruleId: 'R-02',
    applicable: true,
    passed: !missing && !conflict,
    code: missing ? 'MISSING_DOCUMENT' : conflict ? 'TYPE_CONFLICT' : null,
    evidence,
    targets: targetsOf(input.documents),
    detail: { missingTypes, duplicatedTypes, unclassifiedCount, cause, followUp },
  };
}
