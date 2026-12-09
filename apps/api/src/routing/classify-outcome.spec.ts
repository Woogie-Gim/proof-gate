import { describe, expect, it } from 'vitest';
import { CLASSIFY_FAILED, classifyOutcome } from './classify-outcome';

describe('classifyOutcome', () => {
  it('분류 성공이면 그 유형으로 추출한다', () => {
    expect(classifyOutcome({ ok: true, type: 'RECEIPT', attempts: 1 })).toEqual({ next: 'EXTRACT', type: 'RECEIPT' });
  });

  it('재시도까지 스키마 위반이면 CLASSIFY_FAILED로 검수 큐에 보낸다', () => {
    expect(classifyOutcome({ ok: false, issues: '✖ Invalid option', attempts: 2 })).toEqual({ next: 'NEEDS_REVIEW', reasons: [CLASSIFY_FAILED] });
  });
});
