import type { BankCopy, ItemizedBill, Receipt } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { classifyJudgment, type FieldJudgment, type JudgeSettings, resolveExtraction, selectJudgeTargets } from './judge-signal';

const receipt: Receipt = { type: 'RECEIPT', hospital: '온울내과의원', treatmentDate: '2026-11-15', patientName: '권혜솔', paidAmount: 48_000 };
const misread: Receipt = { ...receipt, hospital: '은울내과의원' };
const bank: BankCopy = { type: 'BANK_COPY', accountHolder: '권혜솔', maskedAccountNumber: '518-****-***524' };
const ON: JudgeSettings = { enabled: true, adoptedConfidence: 0.9 };
const OFF: JudgeSettings = { enabled: false, adoptedConfidence: 0.9 };

const judge = (field: string, value: unknown, ok = true): FieldJudgment => ({ field, ok, value: ok ? value : null, attempts: ok ? 1 : 2 });

describe('selectJudgeTargets', () => {
  it('두 회차가 모두 값을 냈지만 다른 필드만 고른다', () => {
    expect(selectJudgeTargets('RECEIPT', receipt, misread)).toEqual(['hospital']);
    expect(selectJudgeTargets('RECEIPT', receipt, { ...misread, paidAmount: 4_800 })).toEqual(['hospital', 'paidAmount']);
  });

  it('일치 필드, null 필드, 스키마 위반 회차는 고르지 않는다', () => {
    expect(selectJudgeTargets('RECEIPT', receipt, { ...receipt })).toEqual([]);
    expect(selectJudgeTargets('RECEIPT', receipt, { ...misread, patientName: null })).toEqual(['hospital']);
    expect(selectJudgeTargets('RECEIPT', receipt, null)).toEqual([]);
    expect(selectJudgeTargets('RECEIPT', null, misread)).toEqual([]);
  });

  it('항목 안에 null이 있는 회차가 있으면 items를 고르지 않는다', () => {
    const bill: ItemizedBill = { type: 'ITEMIZED_BILL', hospital: '온울내과의원', treatmentDate: '2026-11-15', items: [{ name: '진찰료', amount: 18_000 }], total: 18_000 };
    const partial: ItemizedBill = { ...bill, items: [{ name: '진찰료', amount: null }] };
    expect(selectJudgeTargets('ITEMIZED_BILL', bill, partial)).toEqual([]);
    expect(selectJudgeTargets('ITEMIZED_BILL', partial, bill)).toEqual([]);
  });
});

describe('classifyJudgment', () => {
  it('한 회차와 같으면 그 회차 채택, 공백 차이는 같은 값으로 본다', () => {
    expect(classifyJudgment('온울내과의원', '은울내과의원', judge('hospital', '온울내과의원'))).toBe('ADOPTED_RUN1');
    expect(classifyJudgment('은울내과의원', '온울내과의원', judge('hospital', ' 온울내과의원 '))).toBe('ADOPTED_RUN2');
  });

  it('두 값과 모두 다르거나 null이면 불채택, 형식 위반은 실패, 결과 없음은 대기', () => {
    expect(classifyJudgment('은울내과의원', '은올내과의원', judge('hospital', '온울내과의원'))).toBe('REJECTED');
    expect(classifyJudgment('은울내과의원', '은올내과의원', judge('hospital', null))).toBe('REJECTED');
    expect(classifyJudgment('은울내과의원', '은올내과의원', judge('hospital', null, false))).toBe('FAILED');
    expect(classifyJudgment('은울내과의원', '은올내과의원', undefined)).toBe('PENDING');
  });
});

describe('resolveExtraction', () => {
  it('1회차를 채택하면 값은 그대로, 필드 신뢰도는 채택값, 문서 신뢰도는 최솟값', () => {
    const result = resolveExtraction('RECEIPT', receipt, misread, [judge('hospital', '온울내과의원')], ON);
    expect(result.fields).toEqual(receipt);
    expect(result.fieldConfidence.hospital).toBe(0.9);
    expect(result.documentConfidence).toBe(0.9);
    expect(result.judged).toEqual([{ field: 'hospital', outcome: 'ADOPTED_RUN1' }]);
  });

  it('2회차를 채택하면 그 필드만 2회차 값으로 바꾼다', () => {
    const result = resolveExtraction('RECEIPT', misread, receipt, [judge('hospital', '온울내과의원')], ON);
    expect(result.fields).toEqual(receipt);
    expect(result.documentConfidence).toBe(0.9);
  });

  it('불채택과 실패는 신뢰도 0, 값은 1회차 유지', () => {
    const rejected = resolveExtraction('BANK_COPY', bank, { ...bank, maskedAccountNumber: '518-****-****524' }, [judge('maskedAccountNumber', '518-***-***524')], ON);
    expect(rejected.fields).toEqual(bank);
    expect(rejected.fieldConfidence.maskedAccountNumber).toBe(0);
    expect(rejected.documentConfidence).toBe(0);
    expect(rejected.nullFields).toEqual([]);
    const failed = resolveExtraction('RECEIPT', receipt, misread, [judge('hospital', null, false)], ON);
    expect(failed.judged).toEqual([{ field: 'hospital', outcome: 'FAILED' }]);
    expect(failed.documentConfidence).toBe(0);
  });

  it('판정이 꺼져 있으면 기존 규칙대로 불일치 0.5이고 판정 결과를 쓰지 않는다', () => {
    const result = resolveExtraction('RECEIPT', misread, receipt, [judge('hospital', '온울내과의원')], OFF);
    expect(result.fields).toEqual(misread);
    expect(result.fieldConfidence.hospital).toBe(0.5);
    expect(result.judged).toEqual([]);
  });

  it('판정 대상이 아닌 필드의 판정 결과는 무시하고, 일치 문서는 1.0', () => {
    const result = resolveExtraction('RECEIPT', receipt, { ...receipt }, [judge('hospital', '다른값')], ON);
    expect(result.documentConfidence).toBe(1);
    expect(result.judged).toEqual([]);
  });
});
