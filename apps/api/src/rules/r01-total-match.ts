import { type ClaimRuleInput, evidenceOf, notApplicable, pickDocument, type RuleCheck, targetsOf } from './rule-types';

// 판정 불가 사유, 통과와 구분하도록 detail에 기록
function notApplicableReason(hasDocuments: boolean, claimAmount: number | null, hasItems: boolean): string {
  if (!hasDocuments) return 'MISSING_DOCUMENT';
  if (claimAmount === null) return 'NULL_CLAIM_AMOUNT';
  return hasItems ? 'NULL_ITEM_AMOUNT' : 'NULL_ITEMS';
}

// R-01 세부내역서 항목 합계와 청구서 청구 금액 일치, total은 쓰지 않음
export function checkTotalMatch(input: ClaimRuleInput): RuleCheck {
  const targets = targetsOf(input.documents, ['CLAIM_FORM', 'ITEMIZED_BILL']);
  const claim = pickDocument(input.documents, 'CLAIM_FORM');
  const bill = pickDocument(input.documents, 'ITEMIZED_BILL');
  const claimAmount = claim?.fields.claimAmount ?? null;
  const amounts = bill?.fields.items?.map((item) => item.amount) ?? null;
  const nullAmountCount = amounts?.filter((amount) => amount === null).length ?? 0;
  const itemsSum = amounts === null || nullAmountCount > 0
    ? null
    : amounts.reduce<number>((sum, amount) => sum + (amount ?? 0), 0);
  const detail = { itemsSum, claimAmount };

  if (claim === undefined || bill === undefined || claimAmount === null || itemsSum === null) {
    const reason = notApplicableReason(claim !== undefined && bill !== undefined, claimAmount, amounts !== null);
    return notApplicable('R-01', targets, { ...detail, notApplicableReason: reason, nullAmountCount });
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
