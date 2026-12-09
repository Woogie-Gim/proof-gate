import type { ClaimForm, ItemizedBill } from '@proofgate/schema';

// 실행 중인 검증 규칙 목록, SPEC 7.5
export const ACTIVE_RULES = ['R-01'] as const;
export type ActiveRuleId = (typeof ACTIVE_RULES)[number];

export interface RuleCheck {
  ruleId: ActiveRuleId;
  // 필요한 서류나 값이 없어 판정하지 못하면 false, 이때 passed는 true
  applicable: boolean;
  passed: boolean;
  detail: { itemsSum: number | null; claimAmount: number | null };
}

// R-01 세부내역서 항목 합계와 청구서 청구 금액 일치
export function checkTotalMatch(claimForm: ClaimForm | undefined, bill: ItemizedBill | undefined): RuleCheck {
  const claimAmount = claimForm?.claimAmount ?? null;
  const amounts = bill?.items?.map((item) => item.amount) ?? null;
  const itemsSum = amounts === null || amounts.some((amount) => amount === null)
    ? null
    : amounts.reduce<number>((sum, amount) => sum + (amount ?? 0), 0);

  if (claimAmount === null || itemsSum === null) {
    return { ruleId: 'R-01', applicable: false, passed: true, detail: { itemsSum, claimAmount } };
  }
  return { ruleId: 'R-01', applicable: true, passed: itemsSum === claimAmount, detail: { itemsSum, claimAmount } };
}
