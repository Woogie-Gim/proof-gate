import type { DocumentType } from '@proofgate/schema';
import type { DegradationLevel } from './degrade.js';

// 렌더 출력 상대 경로, 세트 ID와 문서 유형과 단계만 사용해 이름 같은 값이 들어가지 않음

export const RENDER_PATH_PATTERN = /^set-\d{4}\/(CLAIM_FORM|ITEMIZED_BILL|RECEIPT|BANK_COPY)-L[123]\.(png|pdf)$/;

export function renderPath(setId: string, type: DocumentType, level: DegradationLevel, ext: 'png' | 'pdf'): string {
  const path = `${setId}/${type}-L${level}.${ext}`;
  if (!RENDER_PATH_PATTERN.test(path)) {
    throw new Error(`렌더 경로 규칙 위반: ${path}`);
  }
  return path;
}
