import { describe, expect, it } from 'vitest';
import { checksForDocument, evaluateClaim, violationsOf } from './rule-engine';
import { RULE_IDS } from './rule-types';
import { CONFIG, inputWith, normalDocs, ruleDoc } from './testing/rule-docs';

describe('evaluateClaim', () => {
  it('정상 claim은 9개 규칙 모두 통과', () => {
    const checks = evaluateClaim(inputWith(), CONFIG);
    expect(checks.map((check) => check.ruleId)).toEqual([...RULE_IDS]);
    expect(violationsOf(checks)).toEqual([]);
  });

  it('문서별 기록 대상: 통장 사본은 R-02, R-03, R-09, 영수증은 R-02~R-04와 R-06~R-08', () => {
    const checks = evaluateClaim(inputWith(), CONFIG);
    expect(checksForDocument(checks, 'claim-1-BANK_COPY').map((check) => check.ruleId)).toEqual(['R-02', 'R-03', 'R-09']);
    expect(checksForDocument(checks, 'claim-1-RECEIPT').map((check) => check.ruleId)).toEqual(['R-02', 'R-03', 'R-04', 'R-06', 'R-07', 'R-08']);
    expect(checksForDocument(checks, 'claim-1-ITEMIZED_BILL').map((check) => check.ruleId)).toEqual(['R-01', 'R-02', 'R-03', 'R-04', 'R-07', 'R-08']);
    expect(checksForDocument(checks, 'claim-1-CLAIM_FORM').map((check) => check.ruleId)).toEqual(['R-01', 'R-02', 'R-03', 'R-04', 'R-05', 'R-06', 'R-09']);
  });

  it('판정 불가는 위반으로 세지 않음', () => {
    const documents = normalDocs().filter((doc) => doc.type !== 'RECEIPT');
    expect(violationsOf(evaluateClaim({ documents, priorDocuments: [] }, CONFIG))).toEqual(['R-02']);
  });

  it('청구서가 오분류되면 R-01은 판정 불가지만 R-02가 claim 전 문서에 사유를 남김', () => {
    const documents = normalDocs().map((doc) =>
      doc.type === 'CLAIM_FORM' ? ruleDoc({ type: 'BANK_COPY', accountHolder: null, maskedAccountNumber: null }, { documentId: doc.documentId }) : doc);
    const checks = evaluateClaim({ documents, priorDocuments: [] }, CONFIG);
    expect(checks.find((check) => check.ruleId === 'R-01')).toMatchObject({ applicable: false });
    expect(violationsOf(checks)).toEqual(['R-02']);
    for (const doc of documents) {
      expect(violationsOf(checksForDocument(checks, doc.documentId))).toContain('R-02');
    }
  });
});
