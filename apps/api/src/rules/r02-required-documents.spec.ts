import { describe, expect, it } from 'vitest';
import { checkRequiredDocuments } from './r02-required-documents';
import { bankCopy, normalDocs, receipt, ruleDoc } from './testing/rule-docs';

const without = (...types: string[]) => normalDocs().filter((doc) => !types.includes(doc.type ?? ''));

describe('checkRequiredDocuments (R-02)', () => {
  it('청구서, 세부내역서, 영수증이 각 1건이면 통과 (통장 사본은 필수 아님)', () => {
    const result = checkRequiredDocuments({ documents: without('BANK_COPY'), priorDocuments: [] });
    expect(result).toMatchObject({ applicable: true, passed: true, code: null, detail: { missingTypes: [], duplicatedTypes: [], cause: null, followUp: null } });
    expect(result.targets).toEqual(['claim-1-CLAIM_FORM', 'claim-1-ITEMIZED_BILL', 'claim-1-RECEIPT']);
  });

  it('필수 유형 누락, 분류 실패 문서가 없으면 보완 요청 후보', () => {
    expect(checkRequiredDocuments({ documents: without('RECEIPT'), priorDocuments: [] })).toMatchObject({
      passed: false,
      code: 'MISSING_DOCUMENT',
      detail: { missingTypes: ['RECEIPT'], cause: 'NOT_SUBMITTED', followUp: 'REQUEST_INFO', unclassifiedCount: 0 },
    });
  });

  it('필수 유형 누락과 분류 실패 문서가 함께 있으면 검수 확인으로 구분', () => {
    const documents = [...without('ITEMIZED_BILL'), ruleDoc(null, { documentId: 'failed' })];
    const result = checkRequiredDocuments({ documents, priorDocuments: [] });
    expect(result).toMatchObject({ passed: false, code: 'MISSING_DOCUMENT', detail: { missingTypes: ['ITEMIZED_BILL'], cause: 'UNCLASSIFIED_PRESENT', followUp: 'REVIEW', unclassifiedCount: 1 } });
    expect(result.targets).not.toContain('failed');
  });

  it('분류 실패 문서가 있어도 필수 유형이 다 있으면 통과', () => {
    expect(checkRequiredDocuments({ documents: [...normalDocs(), ruleDoc(null, { documentId: 'failed' })], priorDocuments: [] })).toMatchObject({ passed: true });
  });

  it('같은 유형 2건은 오분류 의심 TYPE_CONFLICT, 겹친 문서를 근거로 남김', () => {
    // 통장 사본이 영수증으로 오분류된 경우
    const misread = ruleDoc({ ...receipt, hospital: null, treatmentDate: null, patientName: null, paidAmount: null }, { documentId: 'misread', type: 'RECEIPT' });
    const documents = [...without('BANK_COPY'), misread];
    expect(checkRequiredDocuments({ documents, priorDocuments: [] })).toMatchObject({
      passed: false,
      code: 'TYPE_CONFLICT',
      evidence: [
        { documentId: 'claim-1-RECEIPT', field: 'type', value: 'RECEIPT' },
        { documentId: 'misread', field: 'type', value: 'RECEIPT' },
      ],
      detail: { duplicatedTypes: ['RECEIPT'], cause: 'TYPE_CONFLICT', followUp: 'REVIEW' },
    });
  });

  it('오분류로 필수 유형이 빠지고 통장 사본이 겹치면 누락이 우선 사유, 겹침도 기록', () => {
    const receiptAsBank = ruleDoc(bankCopy, { documentId: 'receipt-as-bank', type: 'BANK_COPY' });
    const documents = [...without('RECEIPT'), receiptAsBank];
    expect(checkRequiredDocuments({ documents, priorDocuments: [] })).toMatchObject({
      code: 'MISSING_DOCUMENT',
      detail: { missingTypes: ['RECEIPT'], duplicatedTypes: ['BANK_COPY'], cause: 'NOT_SUBMITTED' },
    });
  });

  it('경계: 문서가 모두 분류 실패면 필수 3종 누락', () => {
    const documents = [ruleDoc(null, { documentId: 'a' }), ruleDoc(null, { documentId: 'b' })];
    expect(checkRequiredDocuments({ documents, priorDocuments: [] })).toMatchObject({
      code: 'MISSING_DOCUMENT',
      targets: [],
      detail: { missingTypes: ['CLAIM_FORM', 'ITEMIZED_BILL', 'RECEIPT'], unclassifiedCount: 2 },
    });
  });
});
