import { describe, expect, it } from 'vitest';
import { sniffMimeType } from './mime';

const bytes = (...values: number[]) => new Uint8Array([...values, 0, 0, 0]);

describe('sniffMimeType', () => {
  it('PNG, JPEG, PDF 시그니처 판별', () => {
    expect(sniffMimeType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('image/png');
    expect(sniffMimeType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffMimeType(new TextEncoder().encode('%PDF-1.7'))).toBe('application/pdf');
  });

  it('허용하지 않는 형식과 빈 파일은 null', () => {
    expect(sniffMimeType(new TextEncoder().encode('<html>'))).toBeNull();
    expect(sniffMimeType(new Uint8Array())).toBeNull();
  });
});
