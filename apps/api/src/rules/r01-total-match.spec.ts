import type { ClaimForm, ItemizedBill } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { checkTotalMatch } from './r01-total-match';

const claimForm: ClaimForm = { type: 'CLAIM_FORM', claimant: '홍길순', claimDate: '2026-11-20', claimAmount: 48_000, accountHolder: '홍길순' };
const bill: ItemizedBill = {
  type: 'ITEMIZED_BILL',
  hospital: '가나의원',
  treatmentDate: '2026-11-15',
  items: [{ name: '진찰료', amount: 18_000 }, { name: '검사료', amount: 30_000 }],
  total: 48_000,
};

describe('checkTotalMatch (R-01)', () => {
  it('항목 합계와 청구 금액이 같으면 통과', () => {
    expect(checkTotalMatch(claimForm, bill)).toEqual({ ruleId: 'R-01', applicable: true, passed: true, detail: { itemsSum: 48_000, claimAmount: 48_000 } });
  });

  it('다르면 위반', () => {
    expect(checkTotalMatch({ ...claimForm, claimAmount: 58_000 }, bill)).toMatchObject({ applicable: true, passed: false });
  });

  it('total이 아니라 항목 합계를 기준으로 비교', () => {
    expect(checkTotalMatch(claimForm, { ...bill, total: 99_000 })).toMatchObject({ passed: true });
  });

  it('서류가 없으면 판정 불가', () => {
    expect(checkTotalMatch(claimForm, undefined)).toMatchObject({ applicable: false, passed: true });
    expect(checkTotalMatch(undefined, bill)).toMatchObject({ applicable: false, passed: true });
  });

  it('청구 금액, 항목 목록, 항목 금액 중 null이 있으면 판정 불가', () => {
    expect(checkTotalMatch({ ...claimForm, claimAmount: null }, bill)).toMatchObject({ applicable: false });
    expect(checkTotalMatch(claimForm, { ...bill, items: null })).toMatchObject({ applicable: false });
    expect(checkTotalMatch(claimForm, { ...bill, items: [{ name: '진찰료', amount: null }] })).toMatchObject({ applicable: false });
  });
});
