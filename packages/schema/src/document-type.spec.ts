import { describe, expect, it } from 'vitest';
import { DOCUMENT_TYPES, documentTypeSchema } from './document-type.js';

describe('documentTypeSchema', () => {
  it.each(DOCUMENT_TYPES)('%s 허용', (type) => {
    expect(documentTypeSchema.parse(type)).toBe(type);
  });

  it('정의되지 않은 유형 거부', () => {
    expect(documentTypeSchema.safeParse('INVOICE').success).toBe(false);
  });
});
