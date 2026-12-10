import { describe, expect, it } from 'vitest';
import { checkDateDeadline } from './r04-date-deadline';
import { CONFIG, inputWith, normalDocs } from './testing/rule-docs';

const dates = (claimDate: string, treatmentDate: string) =>
  inputWith({ CLAIM_FORM: { claimDate }, ITEMIZED_BILL: { treatmentDate }, RECEIPT: { treatmentDate } });

describe('checkDateDeadline (R-04)', () => {
  it('진료일 이후 기한 안에 청구하면 통과, 비교한 날짜를 근거로', () => {
    const result = checkDateDeadline(inputWith(), CONFIG);
    expect(result).toMatchObject({ applicable: true, passed: true, code: null, detail: { claimDate: '2026-11-20', deadlineYears: 3, codes: [] } });
    expect(result.evidence.map((item) => `${item.documentId}.${item.field}`)).toEqual([
      'claim-1-CLAIM_FORM.claimDate',
      'claim-1-ITEMIZED_BILL.treatmentDate',
      'claim-1-RECEIPT.treatmentDate',
    ]);
    expect(result.targets).toEqual(['claim-1-CLAIM_FORM', 'claim-1-ITEMIZED_BILL', 'claim-1-RECEIPT']);
  });

  it('진료일이 청구일보다 늦으면 TREATMENT_AFTER_CLAIM', () => {
    expect(checkDateDeadline(dates('2026-11-20', '2026-11-21'), CONFIG)).toMatchObject({ passed: false, code: 'TREATMENT_AFTER_CLAIM' });
  });

  it('청구일이 기한을 넘으면 DEADLINE_EXCEEDED', () => {
    expect(checkDateDeadline(dates('2026-11-20', '2023-01-01'), CONFIG)).toMatchObject({ passed: false, code: 'DEADLINE_EXCEEDED' });
  });

  it('경계: 같은 날과 정확히 3년째는 통과, 3년 + 1일은 위반', () => {
    expect(checkDateDeadline(dates('2026-11-20', '2026-11-20'), CONFIG)).toMatchObject({ passed: true });
    expect(checkDateDeadline(dates('2026-11-20', '2023-11-20'), CONFIG)).toMatchObject({ passed: true });
    expect(checkDateDeadline(dates('2026-11-21', '2023-11-20'), CONFIG)).toMatchObject({ passed: false, code: 'DEADLINE_EXCEEDED' });
  });

  it('경계: 2월 29일 진료는 3년 뒤 3월 1일까지 통과', () => {
    expect(checkDateDeadline(dates('2027-03-01', '2024-02-29'), CONFIG)).toMatchObject({ passed: true });
    expect(checkDateDeadline(dates('2027-03-02', '2024-02-29'), CONFIG)).toMatchObject({ passed: false });
  });

  it('기한 설정값을 따름', () => {
    expect(checkDateDeadline(dates('2026-11-21', '2025-11-20'), { ...CONFIG, claimDeadlineYears: 1 })).toMatchObject({ passed: false, detail: { deadlineYears: 1 } });
  });

  it('영수증 진료일만 어긋나도 위반, 어긋난 문서만 근거로', () => {
    const result = checkDateDeadline(inputWith({ RECEIPT: { treatmentDate: '2026-11-25' } }), CONFIG);
    expect(result).toMatchObject({ passed: false, code: 'TREATMENT_AFTER_CLAIM' });
    expect(result.evidence.map((item) => item.documentId)).toEqual(['claim-1-CLAIM_FORM', 'claim-1-RECEIPT']);
  });

  it('청구일이 없거나 진료일을 가진 서류가 없으면 판정 불가', () => {
    expect(checkDateDeadline(inputWith({ CLAIM_FORM: { claimDate: null } }), CONFIG)).toMatchObject({ applicable: false, passed: true });
    const onlyClaim = normalDocs().filter((doc) => doc.type === 'CLAIM_FORM');
    expect(checkDateDeadline({ documents: onlyClaim, priorDocuments: [] }, CONFIG)).toMatchObject({ applicable: false });
  });
});
