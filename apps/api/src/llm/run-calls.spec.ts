import { describe, expect, it } from 'vitest';
import { assertNoRealCalls, splitRunCalls } from './run-calls';

const call = (documentId: string | null, costUsd: number) => ({ documentId, costUsd });

describe('splitRunCalls', () => {
  it('같은 시간에 돈 judge:real 호출(document_id 없음)은 모의 실행 비용에 넣지 않음', () => {
    const judgeReal = call(null, 0.011416);
    expect(splitRunCalls([judgeReal], new Set(['doc-1']))).toEqual({ own: [], others: [judgeReal] });
    expect(() => assertNoRealCalls(splitRunCalls([judgeReal], new Set(['doc-1'])).own)).not.toThrow();
  });

  it('이 실행 문서의 호출만 남기고 다른 실행 문서의 호출은 제외', () => {
    const own = [call('doc-1', 0.001), call('doc-2', 0.002)];
    const other = call('doc-9', 0.003);
    expect(splitRunCalls([...own, other], new Set(['doc-1', 'doc-2']))).toEqual({ own, others: [other] });
  });
});

describe('assertNoRealCalls', () => {
  it('모의 실행 문서에 호출 기록이 있으면 실패', () => {
    expect(() => assertNoRealCalls([call('doc-1', 0.001)])).toThrow('실제 모델 호출 1건');
  });
});
