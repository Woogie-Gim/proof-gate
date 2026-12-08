import { describe, expect, it } from 'vitest';
import { decideStep, STALE_RUNNING_MS } from './step-policy';

const now = new Date('2026-12-08T09:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

describe('decideStep', () => {
  it('행이 없으면 insert', () => {
    expect(decideStep(null, now)).toBe('insert');
  });

  it('성공한 행은 재사용', () => {
    expect(decideStep({ status: 'SUCCEEDED', startedAt: ago(1000) }, now)).toBe('reuse');
  });

  it('실패한 행은 같은 행을 갱신해 재시도', () => {
    expect(decideStep({ status: 'FAILED', startedAt: ago(1000) }, now)).toBe('retry');
  });

  it('최근 RUNNING은 다른 워커 처리 중', () => {
    expect(decideStep({ status: 'RUNNING', startedAt: ago(STALE_RUNNING_MS - 1) }, now)).toBe('busy');
  });

  it('오래된 RUNNING은 멈춘 실행으로 보고 넘겨받음', () => {
    expect(decideStep({ status: 'RUNNING', startedAt: ago(STALE_RUNNING_MS) }, now)).toBe('retry');
  });
});
