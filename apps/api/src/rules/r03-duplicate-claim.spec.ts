import { describe, expect, it } from 'vitest';
import { checkDuplicateClaim, claimKey } from './r03-duplicate-claim';
import { inputWith, normalDocs } from './testing/rule-docs';

// 앞선 claim, 같은 내용이지만 파일 해시는 다름
const priorSameFields = normalDocs('claim-0');

describe('checkDuplicateClaim (R-03)', () => {
  it('앞선 claim이 없거나 키가 다르면 통과', () => {
    expect(checkDuplicateClaim(inputWith())).toMatchObject({ applicable: true, passed: true, code: null, detail: { sameFile: false, sameFields: false, duplicateOf: [] } });
    expect(checkDuplicateClaim(inputWith({ CLAIM_FORM: { claimAmount: 48_001 } }, priorSameFields))).toMatchObject({ passed: true });
  });

  it('다른 파일이지만 핵심 필드 키가 같으면 SAME_FIELDS, 양쪽 키 필드를 근거로', () => {
    const result = checkDuplicateClaim(inputWith({}, priorSameFields));
    expect(result).toMatchObject({ passed: false, code: 'SAME_FIELDS', detail: { sameFile: false, sameFields: true, duplicateOf: ['claim-0'] } });
    expect(result.evidence).toContainEqual({ documentId: 'claim-1-CLAIM_FORM', type: 'CLAIM_FORM', field: 'claimant', value: '홍길순' });
    expect(result.evidence).toContainEqual({ documentId: 'claim-0-ITEMIZED_BILL', claimId: 'claim-0', type: 'ITEMIZED_BILL', field: 'treatmentDate', value: '2026-11-15' });
    expect(result.targets).toHaveLength(4);
  });

  it('같은 파일 재업로드는 SAME_FILE로 구분', () => {
    const own = inputWith().documents;
    const prior = own.map((doc) => ({ ...doc, claimId: 'claim-0', documentId: `old-${doc.documentId}` }));
    const result = checkDuplicateClaim({ documents: own, priorDocuments: prior });
    expect(result).toMatchObject({ passed: false, code: 'SAME_FILE', detail: { sameFile: true, sameFields: true, duplicateOf: ['claim-0'] } });
    expect(result.evidence).toContainEqual({ documentId: 'old-claim-1-RECEIPT', claimId: 'claim-0', type: 'RECEIPT', field: 'fileHash', value: 'hash-claim-1-RECEIPT' });
  });

  it('통장 사본만 같은 파일이면 정상 재사용으로 보고 통과', () => {
    const own = inputWith().documents;
    const prior = own.filter((doc) => doc.type === 'BANK_COPY').map((doc) => ({ ...doc, claimId: 'claim-0', documentId: 'old-bank' }));
    expect(checkDuplicateClaim({ documents: own, priorDocuments: prior })).toMatchObject({ passed: true, detail: { sameFile: false } });
  });

  it('이름과 기관명은 공백 차이를 무시하고 비교', () => {
    const spaced = inputWith({ CLAIM_FORM: { claimant: '홍 길순' }, ITEMIZED_BILL: { hospital: ' 가나 내과의원 ' } }, priorSameFields);
    expect(checkDuplicateClaim(spaced)).toMatchObject({ code: 'SAME_FIELDS' });
  });

  it('세부내역서가 없으면 영수증의 진료일과 의료기관으로 키 생성', () => {
    const docs = normalDocs().filter((doc) => doc.type !== 'ITEMIZED_BILL');
    expect(claimKey(docs)?.key).toBe('홍길순|2026-11-15|48000|가나내과의원');
  });

  it('경계: 키 값이 null이면 SAME_FIELDS 판정 불가(null), 파일 비교는 계속', () => {
    expect(checkDuplicateClaim(inputWith({ CLAIM_FORM: { claimAmount: null } }, priorSameFields))).toMatchObject({ applicable: true, passed: true, detail: { sameFields: null } });
  });
});
