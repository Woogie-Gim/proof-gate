import { describe, expect, it } from 'vitest';
import { binomialCdf, clopperPearsonUpper } from './clopper-pearson.js';

describe('clopperPearsonUpper', () => {
  it.each([10, 53, 69, 135, 150])('오류 0건이면 1 - 0.05^(1/n), n=%i', (n) => {
    expect(clopperPearsonUpper(0, n)).toBeCloseTo(1 - 0.05 ** (1 / n), 8);
  });

  it('3의 법칙과 비슷한 크기 (n=53이면 약 5.5%, n=135면 약 2.2%)', () => {
    expect(clopperPearsonUpper(0, 53)).toBeCloseTo(0.0549, 3);
    expect(clopperPearsonUpper(0, 135)).toBeCloseTo(0.0219, 3);
  });

  it('알려진 값: 1/20 상한 약 0.2161, 2/100 상한 약 0.0616', () => {
    expect(clopperPearsonUpper(1, 20)).toBeCloseTo(0.2161, 3);
    expect(clopperPearsonUpper(2, 100)).toBeCloseTo(0.0616, 3);
  });

  it('상한에서 누적분포가 0.05', () => {
    const upper = clopperPearsonUpper(3, 216) ?? 0;
    expect(binomialCdf(3, 216, upper)).toBeCloseTo(0.05, 6);
  });

  it('전부 오류면 1, 분모 0이면 null, 잘못된 건수는 오류', () => {
    expect(clopperPearsonUpper(5, 5)).toBe(1);
    expect(clopperPearsonUpper(0, 0)).toBeNull();
    expect(() => clopperPearsonUpper(3, 2)).toThrow('잘못된 건수');
  });
});
