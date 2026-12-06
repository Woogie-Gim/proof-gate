import { describe, expect, it } from 'vitest';
import { addDays, addYears, isAfter } from './dates.js';
import { createRng, deriveSeed } from './random.js';

describe('createRng', () => {
  it('같은 시드는 같은 수열', () => {
    const a = createRng(123);
    const b = createRng(123);

    expect(Array.from({ length: 5 }, () => a.next())).toEqual(Array.from({ length: 5 }, () => b.next()));
  });

  it('int는 양 끝을 포함한 범위 안의 정수', () => {
    const rng = createRng(1);
    const values = Array.from({ length: 2000 }, () => rng.int(3, 5));

    expect(new Set(values)).toEqual(new Set([3, 4, 5]));
  });

  it('잘못된 범위와 빈 배열은 예외', () => {
    const rng = createRng(1);

    expect(() => rng.int(5, 3)).toThrow();
    expect(() => rng.pick([])).toThrow();
  });
});

describe('deriveSeed', () => {
  it('같은 입력은 같은 시드, 다른 입력은 다른 시드', () => {
    expect(deriveSeed(42, 'R-01', 0)).toBe(deriveSeed(42, 'R-01', 0));
    expect(deriveSeed(42, 'R-01', 0)).not.toBe(deriveSeed(42, 'R-01', 1));
    expect(deriveSeed(42, 'R-01', 0)).not.toBe(deriveSeed(43, 'R-01', 0));
  });
});

describe('dates', () => {
  it('월말과 연말을 넘는 날짜 계산', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('윤일에 연 단위를 더하면 평년은 3월 1일', () => {
    expect(addYears('2024-02-29', 3)).toBe('2027-03-01');
    expect(addYears('2026-11-30', -3)).toBe('2023-11-30');
  });

  it('비교와 잘못된 날짜 거부', () => {
    expect(isAfter('2026-11-02', '2026-11-01')).toBe(true);
    expect(isAfter('2026-11-01', '2026-11-01')).toBe(false);
    expect(() => addDays('2026-02-30', 1)).toThrow();
  });
});
