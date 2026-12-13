import { createHash } from 'node:crypto';
import type { LabeledDocument } from '../label-schema.js';

// 키 정렬 JSON과 sha256, 객체 키 순서와 무관하게 같은 값이면 같은 해시

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// 문서 정답 필드 해시, 플랫폼마다 바이트가 다를 수 있는 PNG 대신 매니페스트에 기록
export function labelHash(doc: LabeledDocument): string {
  return sha256Text(canonicalJson(doc.fields));
}
