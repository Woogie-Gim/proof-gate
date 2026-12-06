import { describe, expect, it } from 'vitest';
import { sha256Hex, storageKey } from './storage-key';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('sha256Hex', () => {
  it('빈 바이트의 알려진 해시 반환', () => {
    expect(sha256Hex(new Uint8Array())).toBe(EMPTY_SHA256);
  });

  it('같은 내용은 같은 해시', () => {
    expect(sha256Hex(Buffer.from('proofgate'))).toBe(sha256Hex(Buffer.from('proofgate')));
  });
});

describe('storageKey', () => {
  it('원본과 마스킹본은 같은 해시로 접두사만 다름', () => {
    expect(storageKey('originals', EMPTY_SHA256)).toBe(`originals/e3/${EMPTY_SHA256}`);
    expect(storageKey('masked', EMPTY_SHA256)).toBe(`masked/e3/${EMPTY_SHA256}`);
  });

  it.each([
    ['대문자', EMPTY_SHA256.toUpperCase()],
    ['길이 부족', EMPTY_SHA256.slice(1)],
    ['경로 문자', `../${EMPTY_SHA256.slice(3)}`],
    ['빈 문자열', ''],
  ])('%s 해시 거부', (_label, hash) => {
    expect(() => storageKey('originals', hash)).toThrow();
  });
});
