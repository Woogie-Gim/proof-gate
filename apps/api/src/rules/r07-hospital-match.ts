import { sameName } from './normalize';
import { type ClaimRuleInput, evidenceOf, notApplicable, pickDocument, type RuleCheck, targetsOf } from './rule-types';

// R-07 세부내역서와 영수증의 의료기관 일치, 공백 차이는 무시
export function checkHospitalMatch(input: ClaimRuleInput): RuleCheck {
  const targets = targetsOf(input.documents, ['ITEMIZED_BILL', 'RECEIPT']);
  const bill = pickDocument(input.documents, 'ITEMIZED_BILL');
  const receipt = pickDocument(input.documents, 'RECEIPT');
  const billHospital = bill?.fields.hospital ?? null;
  const receiptHospital = receipt?.fields.hospital ?? null;
  const detail = { billHospital, receiptHospital };

  if (bill === undefined || receipt === undefined || billHospital === null || receiptHospital === null) {
    return notApplicable('R-07', targets, detail);
  }
  const passed = sameName(billHospital, receiptHospital);
  return {
    ruleId: 'R-07',
    applicable: true,
    passed,
    code: passed ? null : 'HOSPITAL_MISMATCH',
    evidence: [evidenceOf(bill, 'hospital', billHospital), evidenceOf(receipt, 'hospital', receiptHospital)],
    targets,
    detail,
  };
}
