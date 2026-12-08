import { generateDataset } from '@proofgate/eval';
import { describe, expect, it } from 'vitest';
import { NO_INJECTION } from './error-injection';
import type { MockFixtureIndex } from './mock-fixtures';
import { MockLlmProvider } from './mock-llm.provider';

const [set] = generateDataset({ seed: 42 }).sets;
const fixtures: MockFixtureIndex = Object.fromEntries(
  (set?.documents ?? []).map((doc, index) => [String(index).repeat(64), { setId: set?.setId ?? '', docId: doc.docId, fields: doc.fields }]),
);
const input = (fileHash: string) => ({ fileHash, bytes: new Uint8Array(), mimeType: 'image/png' });

describe('MockLlmProvider', () => {
  it('분류는 정답 유형, 추출은 정답 라벨을 반환', async () => {
    const provider = new MockLlmProvider(fixtures, NO_INJECTION);
    for (const [hash, fixture] of Object.entries(fixtures)) {
      await expect(provider.classify(input(hash), { attempt: 1 })).resolves.toBe(fixture.fields.type);
      await expect(provider.extract(input(hash), fixture.fields.type, 1, { attempt: 1 })).resolves.toEqual(fixture.fields);
    }
  });

  it('다른 유형으로 추출하면 그 유형의 필드가 모두 null', async () => {
    const provider = new MockLlmProvider(fixtures, NO_INJECTION);
    const hash = Object.keys(fixtures)[0] ?? '';
    const wrongType = fixtures[hash]?.fields.type === 'BANK_COPY' ? 'RECEIPT' : 'BANK_COPY';

    const output = await provider.extract(input(hash), wrongType, 1, { attempt: 1 });

    expect(output).toMatchObject({ type: wrongType });
    expect(Object.entries(output as Record<string, unknown>).filter(([key]) => key !== 'type').every(([, value]) => value === null)).toBe(true);
  });

  it('픽스처에 없는 파일은 예외, 호출 수는 누적', async () => {
    const provider = new MockLlmProvider(fixtures, NO_INJECTION);
    await expect(provider.classify(input('f'.repeat(64)), { attempt: 1 })).rejects.toThrow('모의 픽스처');
    await provider.classify(input(Object.keys(fixtures)[0] ?? ''), { attempt: 1 });
    expect(provider.callCount).toBe(2);
  });
});
