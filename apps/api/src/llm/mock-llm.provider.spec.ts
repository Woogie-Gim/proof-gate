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

describe('MockLlmProvider 판정', () => {
  const [hash = '', fixture] = Object.entries(fixtures).find(([, f]) => f.fields.type === 'RECEIPT') ?? [];
  const truth = fixture?.fields.type === 'RECEIPT' ? fixture.fields.hospital : null;
  const wrong = `${truth ?? ''}X`;
  const context = (attempt = 1) => ({ attempt, documentId: null, candidates: [truth, wrong] });

  it('오답 비율 0이면 정답, 유형이 다르면 null', async () => {
    const provider = new MockLlmProvider(fixtures, { ...NO_INJECTION, judgeErrorRate: 0 });
    await expect(provider.judgeField(input(hash), 'RECEIPT', 'hospital', context())).resolves.toEqual({ value: truth });
    await expect(provider.judgeField(input(hash), 'BANK_COPY', 'accountHolder', context())).resolves.toEqual({ value: null });
    expect(provider.judgeModel).toBe('mock-large');
    expect(provider.promptVersions.judge).toBe('mock-v1');
  });

  it('오답이면 정답이 아닌 후보를 돌려주고, 후보가 모두 정답이면 정답을 변형한다', async () => {
    const provider = new MockLlmProvider(fixtures, { ...NO_INJECTION, judgeErrorRate: 1 });
    await expect(provider.judgeField(input(hash), 'RECEIPT', 'hospital', context())).resolves.toEqual({ value: wrong });
    const changed = (await provider.judgeField(input(hash), 'RECEIPT', 'hospital', { attempt: 1, documentId: null, candidates: [truth, truth] })) as { value: unknown };
    expect(changed.value).not.toBe(truth);
    expect(typeof changed.value).toBe('string');
  });

  it('같은 시드면 같은 판정, 형식 위반은 시도마다 독립으로 주입', async () => {
    const config = { ...NO_INJECTION, seed: 42, judgeErrorRate: 0.5 };
    const first = await new MockLlmProvider(fixtures, config).judgeField(input(hash), 'RECEIPT', 'hospital', context());
    const second = await new MockLlmProvider(fixtures, config).judgeField(input(hash), 'RECEIPT', 'hospital', context());
    expect(first).toEqual(second);
    const broken = new MockLlmProvider(fixtures, { ...NO_INJECTION, rates: { ...NO_INJECTION.rates, formatViolation: 1 } });
    await expect(broken.judgeField(input(hash), 'RECEIPT', 'hospital', context())).resolves.not.toHaveProperty('value');
  });
});
