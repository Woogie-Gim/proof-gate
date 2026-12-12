import { type ClaimRuleInput, evidenceOf, notApplicable, pickDocument, type RuleCheck, targetsOf } from './rule-types';

// R-08 세부내역서와 영수증의 진료일 일치, 스키마가 ISO 날짜를 보장하므로 문자열 완전 일치
export function checkTreatmentDateMatch(input: ClaimRuleInput): RuleCheck {
  const targets = targetsOf(input.documents, ['ITEMIZED_BILL', 'RECEIPT']);
  const bill = pickDocument(input.documents, 'ITEMIZED_BILL');
  const receipt = pickDocument(input.documents, 'RECEIPT');
  const billDate = bill?.fields.treatmentDate ?? null;
  const receiptDate = receipt?.fields.treatmentDate ?? null;
  const detail = { billDate, receiptDate };

  if (bill === undefined || receipt === undefined || billDate === null || receiptDate === null) {
    return notApplicable('R-08', targets, detail);
  }
  const passed = billDate === receiptDate;
  return {
    ruleId: 'R-08',
    applicable: true,
    passed,
    code: passed ? null : 'TREATMENT_DATE_MISMATCH',
    evidence: [evidenceOf(bill, 'treatmentDate', billDate), evidenceOf(receipt, 'treatmentDate', receiptDate)],
    targets,
    detail,
  };
}
