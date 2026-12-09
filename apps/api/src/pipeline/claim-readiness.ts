import type { DocumentStatus } from '../generated/prisma/enums';

// EXTRACTED 전 상태, 이 상태 문서가 남아 있으면 claim은 아직 검증할 수 없음
export const BEFORE_EXTRACTED: readonly DocumentStatus[] = ['UPLOADED', 'MASKED', 'CLASSIFIED'];

export interface SiblingState {
  id: string;
  status: DocumentStatus;
  type: string | null;
}

// claim 문서 상태로 VALIDATE 대상 결정, 아직 처리 중인 문서가 있으면 null
// 분류 실패 문서(유형 없음)는 이미 NEEDS_REVIEW이므로 대상에서 뺌
export function validationTargets(siblings: readonly SiblingState[]): string[] | null {
  if (siblings.some((sibling) => BEFORE_EXTRACTED.includes(sibling.status))) {
    return null;
  }
  return siblings.filter((sibling) => sibling.type !== null).map((sibling) => sibling.id);
}
