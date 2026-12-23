import { describe, expect, it } from 'vitest';
import { cacheHolders, mergeSteps, type StoredStep, storedStepsSchema } from './step-cache';

const step = (documentId: string, name: StoredStep['step'], contentHash: string): StoredStep => ({ documentId, step: name, contentHash, result: { ok: true } });
const DOC_A = '0190a000-0000-7000-8000-00000000000a';
const DOC_B = '0190a000-0000-7000-8000-00000000000b';

describe('mergeSteps', () => {
  it('같은 단계와 내용 해시는 한 번만 남긴다', () => {
    const classify = step(DOC_A, 'CLASSIFY', 'h1');
    const extract = step(DOC_A, 'EXTRACT', 'h1');
    expect(mergeSteps([classify], [step(DOC_B, 'CLASSIFY', 'h1'), extract])).toEqual([classify, extract]);
  });
});

describe('cacheHolders', () => {
  it('원래 문서 ID마다 하나, 유형이 없고 파일 해시가 실제 파일과 겹치지 않아 R-03 비교에 들어가지 않는다', () => {
    const holders = cacheHolders([step(DOC_A, 'CLASSIFY', 'h1'), step(DOC_A, 'EXTRACT', 'h2'), step(DOC_B, 'CLASSIFY', 'h3')]);
    expect(holders.map((doc) => doc.id)).toEqual([DOC_A, DOC_B]);
    for (const doc of holders) {
      expect(doc.type).toBeNull();
      expect(doc.fileHash).not.toMatch(/^[0-9a-f]{64}$/);
      expect(doc.fileHash.length).toBeLessThanOrEqual(64);
    }
  });
});

describe('storedStepsSchema', () => {
  it('모델 결과 단계만 받는다', () => {
    expect(storedStepsSchema.safeParse([step(DOC_A, 'JUDGE', 'h')]).success).toBe(true);
    expect(storedStepsSchema.safeParse([{ ...step(DOC_A, 'JUDGE', 'h'), step: 'VALIDATE' }]).success).toBe(false);
  });
});
