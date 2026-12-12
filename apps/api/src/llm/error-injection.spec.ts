import { createHash } from 'node:crypto';
import { createRng, generateDataset } from '@proofgate/eval';
import { documentSchemas, type ExtractedDocument } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import {
  classifyWithInjection,
  ERROR_KINDS,
  type ErrorKind,
  extractWithInjection,
  INJECTION_RATE,
  type InjectionConfig,
  NO_INJECTION,
  perturb,
  uniformRates,
  planInjections,
} from './error-injection';

const truths: ExtractedDocument[] = generateDataset({ seed: 42 }).sets.flatMap((set) => set.documents.map((doc) => doc.fields));
const DOC_COUNT = 2000;
const docs = Array.from({ length: DOC_COUNT }, (_, index) => ({
  fileHash: createHash('sha256').update(`doc-${index}`).digest('hex'),
  truth: truths[index % truths.length],
}));

function only(kind: ErrorKind, rate: number, seed = 42): InjectionConfig {
  return { seed, rates: { ...NO_INJECTION.rates, [kind]: rate } };
}

function isValid(output: unknown, truth: ExtractedDocument): boolean {
  return documentSchemas[truth.type].safeParse(output).success;
}

function hasNull(output: unknown): boolean {
  return Object.values(output as Record<string, unknown>).some((value) => value === null);
}

describe('오류 주입 결정성', () => {
  const config: InjectionConfig = { seed: 7, rates: { valueChange: 0.3, nullField: 0.3, formatViolation: 0.3, runMismatch: 0.3, misclassify: 0.3 } };

  it('같은 시드면 분류, 추출, 주입 목록이 같음', () => {
    for (const { fileHash, truth } of docs.slice(0, 200)) {
      expect(classifyWithInjection(config, fileHash, truth.type)).toBe(classifyWithInjection(config, fileHash, truth.type));
      expect(extractWithInjection(config, fileHash, truth, 2, 1)).toEqual(extractWithInjection(config, fileHash, truth, 2, 1));
      expect(planInjections(config, fileHash)).toEqual(planInjections(config, fileHash));
    }
  });

  it('시드가 다르면 주입 대상이 달라짐', () => {
    const plan = (seed: number) => docs.slice(0, 200).map(({ fileHash }) => planInjections({ ...config, seed }, fileHash).join());
    expect(plan(7)).not.toEqual(plan(8));
  });

  it('비율 0이면 정답 그대로', () => {
    for (const { fileHash, truth } of docs.slice(0, 200)) {
      expect(classifyWithInjection(NO_INJECTION, fileHash, truth.type)).toBe(truth.type);
      expect(extractWithInjection(NO_INJECTION, fileHash, truth, 1, 1)).toEqual(truth);
      expect(extractWithInjection(NO_INJECTION, fileHash, truth, 2, 1)).toEqual(truth);
    }
  });
});

describe('오류 주입 비율', () => {
  const RATE = 0.15;
  const TOLERANCE = 0.03;

  const detectors: Record<ErrorKind, (fileHash: string, truth: ExtractedDocument, config: InjectionConfig) => boolean> = {
    valueChange: (h, t, c) => {
      const out = extractWithInjection(c, h, t, 1, 1);
      return isValid(out, t) && !hasNull(out) && JSON.stringify(out) !== JSON.stringify(t);
    },
    nullField: (h, t, c) => hasNull(extractWithInjection(c, h, t, 1, 1)),
    formatViolation: (h, t, c) => !isValid(extractWithInjection(c, h, t, 1, 1), t),
    runMismatch: (h, t, c) =>
      JSON.stringify(extractWithInjection(c, h, t, 1, 1)) === JSON.stringify(t) &&
      JSON.stringify(extractWithInjection(c, h, t, 2, 1)) !== JSON.stringify(t),
    misclassify: (h, t, c) => classifyWithInjection(c, h, t.type) !== t.type,
  };

  it.each(ERROR_KINDS)('%s 관측 비율이 설정값 ±3%p 이내', (kind) => {
    const config = only(kind, RATE);
    const hits = docs.filter(({ fileHash, truth }) => detectors[kind](fileHash, truth, config)).length;
    expect(Math.abs(hits / DOC_COUNT - RATE)).toBeLessThan(TOLERANCE);
  });
});

describe('오류 종류별 동작', () => {
  it('값 변경은 두 회차에 같은 오답이고 스키마는 통과', () => {
    const config = only('valueChange', 1);
    for (const { fileHash, truth } of docs.slice(0, 300)) {
      const run1 = extractWithInjection(config, fileHash, truth, 1, 1);
      expect(run1).toEqual(extractWithInjection(config, fileHash, truth, 2, 1));
      expect(run1).not.toEqual(truth);
      expect(isValid(run1, truth)).toBe(true);
    }
  });

  it('회차 불일치는 2회차에만 나타남', () => {
    const config = only('runMismatch', 1);
    for (const { fileHash, truth } of docs.slice(0, 300)) {
      expect(extractWithInjection(config, fileHash, truth, 1, 1)).toEqual(truth);
      expect(extractWithInjection(config, fileHash, truth, 2, 1)).not.toEqual(truth);
    }
  });

  it('형식 위반은 시도마다 독립이라 재시도에서 일부만 다시 실패', () => {
    const config = only('formatViolation', 0.5);
    const both = docs.filter(({ fileHash, truth }) =>
      !isValid(extractWithInjection(config, fileHash, truth, 1, 1), truth) &&
      !isValid(extractWithInjection(config, fileHash, truth, 1, 2), truth),
    ).length;
    expect(Math.abs(both / DOC_COUNT - 0.25)).toBeLessThan(0.03);
  });

  it('오분류는 정답이 아닌 유형', () => {
    const config = only('misclassify', 1);
    for (const { fileHash, truth } of docs.slice(0, 300)) {
      expect(classifyWithInjection(config, fileHash, truth.type)).not.toBe(truth.type);
    }
  });

  it('perturb는 항상 다른 같은 형식의 값', () => {
    const rng = createRng(1);
    for (let i = 0; i < 200; i++) {
      const amount = perturb(48_000, rng);
      expect(Number.isInteger(amount) && amount !== 48_000 && (amount as number) >= 0).toBe(true);
      expect(perturb(0, rng)).not.toBe(0);
      const date = perturb('2026-11-15', rng);
      expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(date).not.toBe('2026-11-15');
      const account = perturb('123-****-5678', rng) as string;
      expect(account).toMatch(/^[0-9*-]+$/);
      expect(account).toContain('*');
      expect(account).not.toBe('123-****-5678');
    }
  });
});

describe('주입 비율 설정', () => {
  it('현실화 기본은 종류별 3%, 스트레스는 이전 비율 0.15', () => {
    expect(INJECTION_RATE).toEqual({ realistic: 0.03, stress: 0.15 });
  });

  it('uniformRates는 모든 종류에 같은 비율', () => {
    const rates = uniformRates(INJECTION_RATE.realistic);
    expect(Object.keys(rates).sort()).toEqual([...ERROR_KINDS].sort());
    expect(new Set(Object.values(rates))).toEqual(new Set([0.03]));
  });
});
