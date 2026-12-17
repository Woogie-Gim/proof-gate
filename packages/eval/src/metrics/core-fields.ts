import { isDeepStrictEqual } from 'node:util';
import type { DocumentType } from '@proofgate/schema';

// 평가 지표용 핵심 필드와 비핵심 필드 구분 (SPEC 6.5), 신뢰도 계산의 핵심 필드와는 별개

export type MisreadWeight = 'CORE' | 'NON_CORE';

interface ItemLike {
  name?: unknown;
  amount?: unknown;
}

function amountsOf(value: unknown): unknown[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((item: ItemLike | null) => (item !== null && typeof item === 'object' ? item.amount : undefined));
}

// 틀린 필드 하나의 무게, items는 행 수와 금액 배열이 같고 항목명만 다를 때만 비핵심
export function misreadWeight(type: DocumentType, field: string, expected: unknown, actual: unknown): MisreadWeight {
  if (type === 'ITEMIZED_BILL' && field === 'items') {
    const expectedAmounts = amountsOf(expected);
    const actualAmounts = amountsOf(actual);
    if (expectedAmounts !== null && actualAmounts !== null && isDeepStrictEqual(expectedAmounts, actualAmounts)) {
      return 'NON_CORE';
    }
  }
  return 'CORE';
}
