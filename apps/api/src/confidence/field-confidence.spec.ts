import type { ItemizedBill, Receipt } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { computeConfidence, CORE_FIELDS } from './field-confidence';

const receipt: Receipt = { type: 'RECEIPT', hospital: '가나의원', treatmentDate: '2026-11-15', patientName: '홍길순', paidAmount: 48_000 };
const bill: ItemizedBill = {
  type: 'ITEMIZED_BILL',
  hospital: '가나의원',
  treatmentDate: '2026-11-15',
  items: [{ name: '진찰료', amount: 18_000 }, { name: '검사료', amount: 30_000 }],
  total: 48_000,
};

describe('computeConfidence', () => {
  it('두 회차가 같으면 모든 필드 1.0, 문서 1.0', () => {
    const result = computeConfidence('RECEIPT', receipt, { ...receipt });
    expect(Object.values(result.fieldConfidence)).toEqual([1, 1, 1, 1]);
    expect(result).toMatchObject({ nullFields: [], documentConfidence: 1 });
  });

  it('불일치 필드는 0.5, 문서는 최솟값', () => {
    const result = computeConfidence('RECEIPT', receipt, { ...receipt, paidAmount: 50_000 });
    expect(result.fieldConfidence.paidAmount).toBe(0.5);
    expect(result.documentConfidence).toBe(0.5);
  });

  it('어느 회차든 null이면 0', () => {
    const result = computeConfidence('RECEIPT', { ...receipt, hospital: null }, receipt);
    expect(result).toMatchObject({ nullFields: ['hospital'], documentConfidence: 0 });
  });

  it('스키마 위반 회차는 모든 필드 null', () => {
    const result = computeConfidence('RECEIPT', receipt, null);
    expect(result.nullFields).toEqual([...CORE_FIELDS.RECEIPT]);
    expect(result.documentConfidence).toBe(0);
  });

  it.each([['amount', { name: '검사료', amount: null }], ['name', { name: null, amount: 30_000 }]] as const)('항목 안의 %s이 어느 회차든 null이면 items가 0', (_, item) => {
    const partial: ItemizedBill = { ...bill, items: [{ name: '진찰료', amount: 18_000 }, item] };
    for (const [run1, run2] of [[partial, partial], [partial, bill], [bill, partial]] as const) {
      expect(computeConfidence('ITEMIZED_BILL', run1, run2)).toMatchObject({ nullFields: ['items'], fieldConfidence: { items: 0, total: 1 }, documentConfidence: 0 });
    }
  });

  it('배열 필드는 깊은 비교', () => {
    expect(computeConfidence('ITEMIZED_BILL', bill, structuredClone(bill)).fieldConfidence.items).toBe(1);
    const changed = { ...bill, items: [{ name: '진찰료', amount: 18_000 }, { name: '검사료', amount: 31_000 }] };
    expect(computeConfidence('ITEMIZED_BILL', bill, changed).fieldConfidence.items).toBe(0.5);
  });
});
