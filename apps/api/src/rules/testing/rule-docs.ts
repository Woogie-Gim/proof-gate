import type { BankCopy, ClaimForm, ItemizedBill, Receipt } from '@proofgate/schema';
import type { ClaimRuleInput, RuleConfig, RuleDocument } from '../rule-types';

// 규칙 단위 테스트용 정상 claim 문서 빌더

export const CONFIG: RuleConfig = { claimDeadlineYears: 3, autoApproveLimit: 1_000_000 };

export const claimForm: ClaimForm = { type: 'CLAIM_FORM', claimant: '홍길순', claimDate: '2026-11-20', claimAmount: 48_000, accountHolder: '홍길순' };
export const bill: ItemizedBill = {
  type: 'ITEMIZED_BILL',
  hospital: '가나내과의원',
  treatmentDate: '2026-11-15',
  items: [{ name: '진찰료', amount: 18_000 }, { name: '검사료', amount: 30_000 }],
  total: 48_000,
};
export const receipt: Receipt = { type: 'RECEIPT', hospital: '가나내과의원', treatmentDate: '2026-11-15', patientName: '홍길순', paidAmount: 48_000 };
export const bankCopy: BankCopy = { type: 'BANK_COPY', accountHolder: '홍길순', maskedAccountNumber: '110-***-123456' };

export function ruleDoc(fields: RuleDocument['fields'], overrides: Partial<RuleDocument> = {}): RuleDocument {
  const type = overrides.type !== undefined ? overrides.type : fields?.type ?? null;
  const id = overrides.documentId ?? `doc-${type ?? 'UNCLASSIFIED'}`;
  return { documentId: id, claimId: 'claim-1', fileHash: `hash-${id}`, type, fields, ...overrides };
}

// 청구서, 세부내역서, 영수증, 통장 사본 4건의 정상 claim
export function normalDocs(claimId = 'claim-1'): RuleDocument[] {
  return [claimForm, bill, receipt, bankCopy].map((fields) =>
    ruleDoc(fields, { claimId, documentId: `${claimId}-${fields.type}`, fileHash: `hash-${claimId}-${fields.type}` }),
  );
}

// 지정 유형 문서의 필드만 바꾼 claim 입력
export function inputWith(patch: { [K in 'CLAIM_FORM' | 'ITEMIZED_BILL' | 'RECEIPT']?: Record<string, unknown> } = {}, priorDocuments: RuleDocument[] = []): ClaimRuleInput {
  const documents = normalDocs().map((doc) => {
    const key = doc.type;
    const change = key === 'CLAIM_FORM' || key === 'ITEMIZED_BILL' || key === 'RECEIPT' ? patch[key] : undefined;
    return change === undefined || doc.fields === null ? doc : { ...doc, fields: { ...doc.fields, ...change } };
  });
  return { documents, priorDocuments };
}
