import type { DocumentType } from '@proofgate/schema';

// 분류가 재시도까지 스키마 위반일 때의 사유 코드, SPEC 7.5
export const CLASSIFY_FAILED = 'CLASSIFY_FAILED';

export type ClassifyResult =
  | { ok: true; type: DocumentType; attempts: number }
  | { ok: false; issues: string; attempts: number };

export type ClassifyNext =
  | { next: 'EXTRACT'; type: DocumentType }
  | { next: 'NEEDS_REVIEW'; reasons: [typeof CLASSIFY_FAILED] };

// 분류 성공이면 추출로, 실패면 문서를 실패시키지 않고 검수 큐로
export function classifyOutcome(result: ClassifyResult): ClassifyNext {
  return result.ok ? { next: 'EXTRACT', type: result.type } : { next: 'NEEDS_REVIEW', reasons: [CLASSIFY_FAILED] };
}
