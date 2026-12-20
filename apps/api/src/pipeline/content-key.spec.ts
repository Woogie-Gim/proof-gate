import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../storage/storage-key';
import { contentKey } from './content-key';

const FILE_HASH = sha256Hex(Buffer.from('document'));
const HAIKU = { model: 'claude-haiku-5-5', promptVersion: 'extract-v1' };

describe('contentKey', () => {
  it('MASK는 file_hash를 그대로 쓴다', () => {
    expect(contentKey('MASK', FILE_HASH)).toBe(FILE_HASH);
  });

  it('문서 단계는 키를 비운다', () => {
    expect(contentKey('VALIDATE', FILE_HASH)).toBeNull();
    expect(contentKey('ROUTE', FILE_HASH, HAIKU)).toBeNull();
  });

  it('모델 단계는 file_hash, 모델, 프롬프트 버전의 sha256이다', () => {
    const key = contentKey('EXTRACT', FILE_HASH, HAIKU);
    expect(key).toBe(sha256Hex(Buffer.from(`${FILE_HASH}:claude-haiku-5-5:extract-v1`)));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toBe(FILE_HASH);
  });

  it('모델이나 프롬프트 버전이 바뀌면 키가 바뀐다', () => {
    const base = contentKey('EXTRACT', FILE_HASH, HAIKU);
    expect(contentKey('EXTRACT', FILE_HASH, { ...HAIKU, model: 'mock' })).not.toBe(base);
    expect(contentKey('EXTRACT', FILE_HASH, { ...HAIKU, promptVersion: 'extract-v2' })).not.toBe(base);
  });

  it('같은 입력이면 같은 키다', () => {
    expect(contentKey('CLASSIFY', FILE_HASH, HAIKU)).toBe(contentKey('CLASSIFY', FILE_HASH, { ...HAIKU }));
  });

  it('QUALITY는 file_hash, quality, 품질 버전의 sha256이고 버전이 바뀌면 키가 바뀐다', () => {
    const quality = { model: 'quality', promptVersion: 'quality-v1' };
    expect(contentKey('QUALITY', FILE_HASH, quality)).toBe(sha256Hex(Buffer.from(`${FILE_HASH}:quality:quality-v1`)));
    expect(contentKey('QUALITY', FILE_HASH, { ...quality, promptVersion: 'quality-v2' })).not.toBe(contentKey('QUALITY', FILE_HASH, quality));
    expect(() => contentKey('QUALITY', FILE_HASH)).toThrow('모델과 프롬프트 버전');
  });

  it('모델 단계에 모델 정보가 없으면 오류', () => {
    expect(() => contentKey('CLASSIFY', FILE_HASH)).toThrow('모델과 프롬프트 버전');
  });
});

describe('contentKey JUDGE', () => {
  const EXTRACT_KEY = contentKey('EXTRACT', FILE_HASH, HAIKU) ?? '';
  const OPUS = { model: 'claude-opus-5-5', promptVersion: 'judge-v1', upstreamKey: EXTRACT_KEY };

  it('EXTRACT 키, 대형 모델, 판정 프롬프트 버전의 sha256이다', () => {
    expect(contentKey('JUDGE', FILE_HASH, OPUS)).toBe(sha256Hex(Buffer.from(`${EXTRACT_KEY}:claude-opus-5-5:judge-v1`)));
  });

  it('추출 키나 판정 모델, 프롬프트 버전이 바뀌면 키가 바뀐다', () => {
    const base = contentKey('JUDGE', FILE_HASH, OPUS);
    expect(contentKey('JUDGE', FILE_HASH, { ...OPUS, upstreamKey: contentKey('EXTRACT', FILE_HASH, { ...HAIKU, promptVersion: 'extract-v2' }) ?? '' })).not.toBe(base);
    expect(contentKey('JUDGE', FILE_HASH, { ...OPUS, model: 'claude-sonnet-5-5' })).not.toBe(base);
    expect(contentKey('JUDGE', FILE_HASH, { ...OPUS, promptVersion: 'judge-v2' })).not.toBe(base);
  });

  it('EXTRACT 키가 없으면 오류', () => {
    expect(() => contentKey('JUDGE', FILE_HASH, { model: 'claude-opus-5-5', promptVersion: 'judge-v1' })).toThrow('EXTRACT 키');
  });
});
