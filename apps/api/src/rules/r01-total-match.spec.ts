import { describe, expect, it } from 'vitest';
import { checkTotalMatch } from './r01-total-match';
import { bill, inputWith, normalDocs } from './testing/rule-docs';

describe('checkTotalMatch (R-01)', () => {
  it('항목 합계와 청구 금액이 같으면 통과', () => {
    expect(checkTotalMatch(inputWith())).toEqual({
      ruleId: 'R-01',
      applicable: true,
      passed: true,
      code: null,
      evidence: [
        { documentId: 'claim-1-ITEMIZED_BILL', type: 'ITEMIZED_BILL', field: 'items', value: 48_000 },
        { documentId: 'claim-1-CLAIM_FORM', type: 'CLAIM_FORM', field: 'claimAmount', value: 48_000 },
      ],
      targets: ['claim-1-CLAIM_FORM', 'claim-1-ITEMIZED_BILL'],
      detail: { itemsSum: 48_000, claimAmount: 48_000 },
    });
  });

  it('다르면 위반, 사유 TOTAL_MISMATCH', () => {
    expect(checkTotalMatch(inputWith({ CLAIM_FORM: { claimAmount: 58_000 } }))).toMatchObject({ applicable: true, passed: false, code: 'TOTAL_MISMATCH' });
  });

  it('경계: 1원 차이도 위반', () => {
    expect(checkTotalMatch(inputWith({ CLAIM_FORM: { claimAmount: 48_001 } }))).toMatchObject({ passed: false });
  });

  it('total이 아니라 항목 합계를 기준으로 비교', () => {
    expect(checkTotalMatch(inputWith({ ITEMIZED_BILL: { total: 99_000 } }))).toMatchObject({ passed: true });
  });

  it('서류가 없으면 판정 불가', () => {
    const withoutBill = normalDocs().filter((doc) => doc.type !== 'ITEMIZED_BILL');
    expect(checkTotalMatch({ documents: withoutBill, priorDocuments: [] })).toMatchObject({ applicable: false, passed: true, code: null, detail: { notApplicableReason: 'MISSING_DOCUMENT' } });
  });

  it('청구 금액, 항목 목록, 항목 금액 중 null이 있으면 판정 불가', () => {
    expect(checkTotalMatch(inputWith({ CLAIM_FORM: { claimAmount: null } }))).toMatchObject({ applicable: false, detail: { notApplicableReason: 'NULL_CLAIM_AMOUNT' } });
    expect(checkTotalMatch(inputWith({ ITEMIZED_BILL: { items: null } }))).toMatchObject({ applicable: false, detail: { notApplicableReason: 'NULL_ITEMS' } });
    expect(checkTotalMatch(inputWith({ ITEMIZED_BILL: { items: [{ ...bill.items?.[0], amount: null }] } }))).toMatchObject({ applicable: false });
  });

  it('항목 금액 null은 0으로 더하지 않고 통과와 구분되는 사유를 남김', () => {
    const items = [...(bill.items ?? []), { name: '약제비', amount: null }];
    expect(checkTotalMatch(inputWith({ ITEMIZED_BILL: { items } }))).toMatchObject({
      applicable: false,
      evidence: [],
      detail: { itemsSum: null, claimAmount: 48_000, notApplicableReason: 'NULL_ITEM_AMOUNT', nullAmountCount: 1 },
    });
    expect(checkTotalMatch(inputWith()).detail).not.toHaveProperty('notApplicableReason');
  });
});
