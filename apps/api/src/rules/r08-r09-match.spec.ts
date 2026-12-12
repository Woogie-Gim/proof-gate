import { describe, expect, it } from 'vitest';
import { checkTreatmentDateMatch } from './r08-treatment-date-match';
import { checkAccountHolderMatch } from './r09-account-holder-match';
import { evaluateClaim, violationsOf } from './rule-engine';
import { CONFIG, inputWith, normalDocs } from './testing/rule-docs';

const without = (type: string) => ({ documents: normalDocs().filter((doc) => doc.type !== type), priorDocuments: [] });

describe('checkTreatmentDateMatch (R-08)', () => {
  it('세부내역서와 영수증 진료일이 같으면 통과', () => {
    expect(checkTreatmentDateMatch(inputWith())).toMatchObject({
      applicable: true,
      passed: true,
      code: null,
      targets: ['claim-1-ITEMIZED_BILL', 'claim-1-RECEIPT'],
    });
  });

  it('다르면 TREATMENT_DATE_MISMATCH, 두 문서의 값을 근거로 두 문서 모두에 기록', () => {
    expect(checkTreatmentDateMatch(inputWith({ RECEIPT: { treatmentDate: '2026-11-13' } }))).toMatchObject({
      applicable: true,
      passed: false,
      code: 'TREATMENT_DATE_MISMATCH',
      evidence: [
        { documentId: 'claim-1-ITEMIZED_BILL', field: 'treatmentDate', value: '2026-11-15' },
        { documentId: 'claim-1-RECEIPT', field: 'treatmentDate', value: '2026-11-13' },
      ],
      targets: ['claim-1-ITEMIZED_BILL', 'claim-1-RECEIPT'],
    });
  });

  it('경계: 하루 차이도 위반', () => {
    expect(checkTreatmentDateMatch(inputWith({ ITEMIZED_BILL: { treatmentDate: '2026-11-16' } }))).toMatchObject({ passed: false });
  });

  it('한쪽이 null이면 판정 불가, 위반으로 세지 않음', () => {
    const input = inputWith({ RECEIPT: { treatmentDate: null } });
    expect(checkTreatmentDateMatch(input)).toMatchObject({ applicable: false, passed: true, code: null, evidence: [] });
    expect(violationsOf(evaluateClaim(input, CONFIG))).not.toContain('R-08');
  });

  it('세부내역서나 영수증이 없으면 판정 불가', () => {
    expect(checkTreatmentDateMatch(without('ITEMIZED_BILL'))).toMatchObject({ applicable: false, passed: true, targets: ['claim-1-RECEIPT'] });
    expect(checkTreatmentDateMatch(without('RECEIPT'))).toMatchObject({ applicable: false, passed: true });
  });
});

describe('checkAccountHolderMatch (R-09)', () => {
  it('청구서와 통장 사본 예금주가 같으면 통과', () => {
    expect(checkAccountHolderMatch(inputWith())).toMatchObject({
      applicable: true,
      passed: true,
      code: null,
      targets: ['claim-1-CLAIM_FORM', 'claim-1-BANK_COPY'],
    });
  });

  it('다르면 ACCOUNT_HOLDER_MISMATCH, 두 문서의 값을 근거로 두 문서 모두에 기록', () => {
    expect(checkAccountHolderMatch(inputWith({ BANK_COPY: { accountHolder: '김태다' } }))).toMatchObject({
      applicable: true,
      passed: false,
      code: 'ACCOUNT_HOLDER_MISMATCH',
      evidence: [
        { documentId: 'claim-1-CLAIM_FORM', field: 'accountHolder', value: '홍길순' },
        { documentId: 'claim-1-BANK_COPY', field: 'accountHolder', value: '김태다' },
      ],
      targets: ['claim-1-CLAIM_FORM', 'claim-1-BANK_COPY'],
    });
  });

  it('경계: 공백 차이는 같은 이름, 한 글자 차이는 위반', () => {
    expect(checkAccountHolderMatch(inputWith({ BANK_COPY: { accountHolder: ' 홍 길순 ' } }))).toMatchObject({ passed: true });
    expect(checkAccountHolderMatch(inputWith({ BANK_COPY: { accountHolder: '홍길선' } }))).toMatchObject({ passed: false });
  });

  it('청구인과 예금주가 달라도 두 예금주가 같으면 통과 (본인 외 계좌 허용)', () => {
    expect(checkAccountHolderMatch(inputWith({ CLAIM_FORM: { accountHolder: '김태다' }, BANK_COPY: { accountHolder: '김태다' } }))).toMatchObject({ passed: true });
  });

  it('한쪽이 null이면 판정 불가, 위반으로 세지 않음', () => {
    const input = inputWith({ CLAIM_FORM: { accountHolder: null } });
    expect(checkAccountHolderMatch(input)).toMatchObject({ applicable: false, passed: true, code: null, evidence: [] });
    expect(violationsOf(evaluateClaim(input, CONFIG))).not.toContain('R-09');
  });

  it('통장 사본은 필수가 아니므로 없으면 판정 불가이고 다른 위반도 없음', () => {
    const input = without('BANK_COPY');
    expect(checkAccountHolderMatch(input)).toMatchObject({ applicable: false, passed: true, targets: ['claim-1-CLAIM_FORM'] });
    expect(violationsOf(evaluateClaim(input, CONFIG))).toEqual([]);
  });
});
