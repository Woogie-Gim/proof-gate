import { isDeepStrictEqual } from 'node:util';
import type { ExtractedDocument } from '@proofgate/schema';
import { misreadWeight, type MisreadWeight } from './core-fields.js';

// 정답 라벨 문서와 채택 값의 필드 비교 (SPEC 6.5 필드 정의)

export interface FieldMatch {
  field: string;
  expected: unknown;
  // 채택 값이 없거나 유형이 다르면 null
  actual: unknown;
  ok: boolean;
  // 최상위 값이 null이거나 채택 값 자체가 없음
  isNull: boolean;
  // 오답일 때 핵심 오독인지 비핵심 오독인지 (SPEC 6.5), 맞으면 null
  weight: MisreadWeight | null;
}

// 문자열은 앞뒤 공백만 무시, 배열(items)과 나머지는 깊게 비교
export function sameValue(expected: unknown, actual: unknown): boolean {
  if (typeof expected === 'string' && typeof actual === 'string') {
    return expected.trim() === actual.trim();
  }
  return isDeepStrictEqual(expected, actual);
}

// 라벨의 type을 뺀 최상위 키마다 비교, 채택 값이 없거나 유형이 다르면 모두 오답
export function compareFields(label: ExtractedDocument, adopted: ExtractedDocument | null): FieldMatch[] {
  const actualFields: Record<string, unknown> | null = adopted !== null && adopted.type === label.type ? adopted : null;
  return Object.entries(label)
    .filter(([field]) => field !== 'type')
    .map(([field, expected]) => {
      const actual = actualFields?.[field] ?? null;
      const ok = actual !== null && sameValue(expected, actual);
      return { field, expected, actual, ok, isNull: actual === null, weight: ok ? null : misreadWeight(label.type, field, expected, actual) };
    });
}
