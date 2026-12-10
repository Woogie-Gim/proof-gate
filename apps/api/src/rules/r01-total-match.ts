import { type ClaimRuleInput, evidenceOf, notApplicable, pickDocument, type RuleCheck, targetsOf } from './rule-types';

// R-01 세부내역서 항목 합계와 청구서 청구 금액 일치, total은 쓰지 않음
export function checkTotalMatch(input: ClaimRuleInput): RuleCheck {
  const targets = targetsOf(input.documents, ['CLAIM_FORM', 'ITEMIZED_BILL']);
  const claim = pickDocument(input.documents, 'CLAIM_FORM');
  const bill = pickDocument(input.documents, 'ITEMIZED_BILL');
  const claimAmount = claim?.fields.claimAmount ?? null;
  const amounts = bill?.fields.items?.map((item) => item.amount) ?? null;
  const itemsSum = amounts === null || amounts.some((amount) => amount === null)
    ? null
    : amounts.reduce<number>((sum, amount) => sum + (amount ?? 0), 0);
  const detail = { itemsSum, claimAmount };

  if (claim === undefined || bill === undefined || claimAmount === null || itemsSum === null) {
    return notApplicable('R-01', targets, detail);
  }
  const passed = itemsSum === claimAmount;
  return {
    ruleId: 'R-01',
    applicable: true,
    passed,
    code: passed ? null : 'TOTAL_MISMATCH',
    evidence: [evidenceOf(bill, 'items', itemsSum), evidenceOf(claim, 'claimAmount', claimAmount)],
    targets,
    detail,
  };
}
