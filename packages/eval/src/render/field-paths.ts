import type { ExtractedDocument } from '@proofgate/schema';

// 라벨 필드를 data-field 경로와 값으로 펼침, 예: items.0.amount -> 18000
export function labelFieldPaths(fields: ExtractedDocument): Map<string, string | number> {
  const paths = new Map<string, string | number>();

  const walk = (value: unknown, path: string) => {
    if (typeof value === 'string' || typeof value === 'number') {
      paths.set(path, value);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}.${index}`));
    } else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        walk(child, path === '' ? key : `${path}.${key}`);
      }
    }
  };

  walk(Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'type')), '');
  return paths;
}
