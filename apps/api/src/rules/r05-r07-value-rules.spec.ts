import { describe, expect, it } from 'vitest';
import { checkAmountLimit } from './r05-amount-limit';
import { checkClaimantMatch } from './r06-claimant-match';
import { checkHospitalMatch } from './r07-hospital-match';
import { CONFIG, inputWith, normalDocs } from './testing/rule-docs';

const without = (type: string) => ({ documents: normalDocs().filter((doc) => doc.type !== type), priorDocuments: [] });

describe('checkAmountLimit (R-05)', () => {
  it('한도 이하면 통과', () => {
    expect(checkAmountLimit(inputWith(), CONFIG)).toMatchObject({ applicable: true, passed: true, code: null, targets: ['claim-1-CLAIM_FORM'] });
  });

  it('한도 초과면 OVER_LIMIT, 청구 금액을 근거로', () => {
    expect(checkAmountLimit(inputWith({ CLAIM_FORM: { claimAmount: 2_400_000 } }), CONFIG)).toMatchObject({
      passed: false,
      code: 'OVER_LIMIT',
      evidence: [{ documentId: 'claim-1-CLAIM_FORM', field: 'claimAmount', value: 2_400_000 }],
      detail: { claimAmount: 2_400_000, limit: 1_000_000 },
    });
  });

  it('경계: 한도와 같으면 통과, 1원 넘으면 위반', () => {
    expect(checkAmountLimit(inputWith({ CLAIM_FORM: { claimAmount: 1_000_000 } }), CONFIG)).toMatchObject({ passed: true });
    expect(checkAmountLimit(inputWith({ CLAIM_FORM: { claimAmount: 1_000_001 } }), CONFIG)).toMatchObject({ passed: false });
  });

  it('한도 설정값을 따름', () => {
    expect(checkAmountLimit(inputWith(), { ...CONFIG, autoApproveLimit: 40_000 })).toMatchObject({ passed: false });
  });

  it('청구서가 없거나 금액이 null이면 판정 불가', () => {
    expect(checkAmountLimit(without('CLAIM_FORM'), CONFIG)).toMatchObject({ applicable: false, passed: true });
    expect(checkAmountLimit(inputWith({ CLAIM_FORM: { claimAmount: null } }), CONFIG)).toMatchObject({ applicable: false });
  });
});

describe('checkClaimantMatch (R-06)', () => {
  it('청구인과 영수증 환자명이 같으면 통과', () => {
    expect(checkClaimantMatch(inputWith())).toMatchObject({ applicable: true, passed: true, targets: ['claim-1-CLAIM_FORM', 'claim-1-RECEIPT'] });
  });

  it('다르면 CLAIMANT_MISMATCH, 두 필드를 근거로', () => {
    expect(checkClaimantMatch(inputWith({ RECEIPT: { patientName: '김철수' } }))).toMatchObject({
      passed: false,
      code: 'CLAIMANT_MISMATCH',
      evidence: [
        { documentId: 'claim-1-CLAIM_FORM', field: 'claimant', value: '홍길순' },
        { documentId: 'claim-1-RECEIPT', field: 'patientName', value: '김철수' },
      ],
    });
  });

  it('경계: 공백 차이는 같은 이름, 한 글자 차이는 위반', () => {
    expect(checkClaimantMatch(inputWith({ RECEIPT: { patientName: ' 홍 길순 ' } }))).toMatchObject({ passed: true });
    expect(checkClaimantMatch(inputWith({ RECEIPT: { patientName: '홍길선' } }))).toMatchObject({ passed: false });
  });

  it('영수증이 없거나 값이 null이면 판정 불가', () => {
    expect(checkClaimantMatch(without('RECEIPT'))).toMatchObject({ applicable: false, passed: true });
    expect(checkClaimantMatch(inputWith({ CLAIM_FORM: { claimant: null } }))).toMatchObject({ applicable: false });
  });
});

describe('checkHospitalMatch (R-07)', () => {
  it('세부내역서와 영수증 의료기관이 같으면 통과', () => {
    expect(checkHospitalMatch(inputWith())).toMatchObject({ applicable: true, passed: true, targets: ['claim-1-ITEMIZED_BILL', 'claim-1-RECEIPT'] });
  });

  it('다르면 HOSPITAL_MISMATCH, 두 필드를 근거로', () => {
    expect(checkHospitalMatch(inputWith({ RECEIPT: { hospital: '다라외과의원' } }))).toMatchObject({
      passed: false,
      code: 'HOSPITAL_MISMATCH',
      evidence: [
        { documentId: 'claim-1-ITEMIZED_BILL', field: 'hospital', value: '가나내과의원' },
        { documentId: 'claim-1-RECEIPT', field: 'hospital', value: '다라외과의원' },
      ],
    });
  });

  it('경계: 공백 차이는 같은 기관, 한 글자 차이는 위반', () => {
    expect(checkHospitalMatch(inputWith({ RECEIPT: { hospital: '가나 내과의원' } }))).toMatchObject({ passed: true });
    expect(checkHospitalMatch(inputWith({ RECEIPT: { hospital: '가다내과의원' } }))).toMatchObject({ passed: false });
  });

  it('세부내역서가 없으면 판정 불가', () => {
    expect(checkHospitalMatch(without('ITEMIZED_BILL'))).toMatchObject({ applicable: false, passed: true });
  });
});
