import type { ExtractedDocument, PostEntryInput } from '@proofgate/schema';
import type { DocumentStatus } from '../generated/prisma/enums';

// 전기 조건과 전기 값, DB를 모르는 순수 함수 (SPEC 7.12)

export const APPROVED_STATUSES = ['AUTO_APPROVED', 'APPROVED'] as const satisfies readonly DocumentStatus[];

const POSTABLE: readonly DocumentStatus[] = [...APPROVED_STATUSES, 'POSTED'];

export interface PostingDocument {
  id: string;
  type: string | null;
  status: DocumentStatus;
}

// 청구마다 고정된 키, 재시도와 재실행에도 같음
export function postingKeyOf(claimId: string): string {
  return `claim:${claimId}`;
}

// 모든 문서가 승인된 청구의 청구서 문서, POST 단계 행과 잡을 이 문서에만 둠. 전기할 수 없으면 null
// POSTED는 상태 갱신 뒤 다시 실행된 잡이 저장된 결과를 재사용하도록 허용
export function postingDocumentOf<T extends PostingDocument>(documents: readonly T[]): T | null {
  if (!documents.every((doc) => POSTABLE.includes(doc.status))) return null;
  const forms = documents.filter((doc) => doc.type === 'CLAIM_FORM');
  return forms.length === 1 ? (forms[0] ?? null) : null;
}

// 검수 수정값이 반영된 문서 값으로 만든 전기 요청, 값을 알 수 없는 문서가 있거나 필요한 값이 비면 null
export function buildPostEntry(claimId: string, documents: readonly (ExtractedDocument | null)[]): PostEntryInput | null {
  if (documents.includes(null)) return null;
  const form = documents.find((doc) => doc?.type === 'CLAIM_FORM');
  const bank = documents.find((doc) => doc?.type === 'BANK_COPY');
  if (form?.type !== 'CLAIM_FORM' || form.claimDate === null || form.claimAmount === null || form.accountHolder === null) return null;
  // 통장 사본을 냈는데 계좌번호가 비어 있으면 전기하지 않음
  if (bank?.type === 'BANK_COPY' && bank.maskedAccountNumber === null) return null;
  return {
    idempotencyKey: postingKeyOf(claimId),
    claimId,
    claimDate: form.claimDate,
    amount: form.claimAmount,
    accountHolder: form.accountHolder,
    maskedAccountNumber: bank?.type === 'BANK_COPY' ? bank.maskedAccountNumber : null,
  };
}
