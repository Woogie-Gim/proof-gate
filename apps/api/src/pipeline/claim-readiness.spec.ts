import { describe, expect, it } from 'vitest';
import { validationTargets } from './claim-readiness';

describe('validationTargets', () => {
  it('처리 중인 문서가 남아 있으면 아직 검증하지 않는다', () => {
    expect(validationTargets([
      { id: 'a', status: 'EXTRACTED', type: 'CLAIM_FORM' },
      { id: 'b', status: 'MASKED', type: null },
    ])).toBeNull();
  });

  it('모두 추출되면 전 문서가 대상이다', () => {
    expect(validationTargets([
      { id: 'a', status: 'EXTRACTED', type: 'CLAIM_FORM' },
      { id: 'b', status: 'EXTRACTED', type: 'RECEIPT' },
    ])).toEqual(['a', 'b']);
  });

  it('분류 실패 문서는 claim을 멈추지 않고 대상에서만 빠진다', () => {
    expect(validationTargets([
      { id: 'a', status: 'EXTRACTED', type: 'CLAIM_FORM' },
      { id: 'b', status: 'NEEDS_REVIEW', type: null },
      { id: 'c', status: 'EXTRACTED', type: 'ITEMIZED_BILL' },
    ])).toEqual(['a', 'c']);
  });

  it('모든 문서가 분류 실패면 대상이 없다', () => {
    expect(validationTargets([{ id: 'a', status: 'NEEDS_REVIEW', type: null }])).toEqual([]);
  });

  it('이미 분기까지 끝난 문서도 다시 등록 대상이다 (단계 행이 재사용으로 막음)', () => {
    expect(validationTargets([
      { id: 'a', status: 'AUTO_APPROVED', type: 'CLAIM_FORM' },
      { id: 'b', status: 'EXTRACTED', type: 'RECEIPT' },
    ])).toEqual(['a', 'b']);
  });
});
