// 지표 비율, 분모가 0이면 숫자 대신 "해당 없음" (SPEC 6.5)

export const NOT_APPLICABLE = '해당 없음';

export interface Ratio {
  numerator: number;
  denominator: number;
  rate: number | null;
  display: string;
}

export function ratio(numerator: number, denominator: number): Ratio {
  if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || numerator < 0 || denominator < 0 || numerator > denominator) {
    throw new Error(`잘못된 비율 ${numerator}/${denominator}`);
  }
  if (denominator === 0) {
    return { numerator, denominator, rate: null, display: NOT_APPLICABLE };
  }
  const rate = numerator / denominator;
  return { numerator, denominator, rate, display: `${(rate * 100).toFixed(1)}% (${numerator}/${denominator})` };
}

// 조건을 만족하는 항목 수 / 전체 항목 수
export function ratioOf<T>(items: readonly T[], predicate: (item: T) => boolean): Ratio {
  return ratio(items.filter(predicate).length, items.length);
}
