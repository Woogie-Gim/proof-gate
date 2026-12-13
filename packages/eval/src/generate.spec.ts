import { describe, expect, it } from 'vitest';
import { generatorConfigSchema } from './config.js';
import { DEPARTMENTS, GIVEN_SYLLABLES, PLACE_SYLLABLES, SURNAMES } from './fake-data.js';
import { generateDataset } from './generate.js';
import { type ClaimSetLabel, claimSetLabelSchema } from './label-schema.js';
import { referenceViolations } from './reference-judge.js';

const LIMIT = 1_000_000;
const DEADLINE_YEARS = 3;
const NO_EXPANSION = { normalCount: 0, perViolationCount: 0 };

describe('generateDataset 결정성', () => {
  it('같은 시드는 같은 결과', () => {
    const a = generateDataset({ seed: 42 });
    const b = generateDataset({ seed: 42 });

    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('다른 시드는 다른 결과', () => {
    const a = generateDataset({ seed: 1 });
    const b = generateDataset({ seed: 2 });

    expect(JSON.stringify(a.sets)).not.toBe(JSON.stringify(b.sets));
  });

  it('정상 세트 수를 바꿔도 위반 세트의 서류 내용은 유지', () => {
    const fieldsOf = (sets: ClaimSetLabel[], scenario: string) =>
      sets.filter((s) => s.scenario === scenario).map((s) => s.documents.map((d) => d.fields));

    const small = generateDataset({ seed: 7, normalCount: 5, expansion: NO_EXPANSION });
    const large = generateDataset({ seed: 7, normalCount: 15, expansion: NO_EXPANSION });

    for (const rule of ['R-01', 'R-02', 'R-04', 'R-05', 'R-06', 'R-07', 'R-08', 'R-09']) {
      expect(fieldsOf(large.sets, rule)).toEqual(fieldsOf(small.sets, rule));
    }
  });
});

describe('generateDataset 라벨', () => {
  const seeds = Array.from({ length: 20 }, (_, i) => i + 1);

  it('구성과 매니페스트 개수 일치', () => {
    const { manifest, sets } = generateDataset({ seed: 42, normalCount: 10, perViolationCount: 2, expansion: NO_EXPANSION });

    expect(sets).toHaveLength(10 + 9 * 2);
    expect(manifest.setCount).toBe(sets.length);
    expect(manifest.scenarioCounts).toEqual({
      NORMAL: 10, 'R-01': 2, 'R-02': 2, 'R-03': 2, 'R-04': 2, 'R-05': 2, 'R-06': 2, 'R-07': 2, 'R-08': 2, 'R-09': 2,
    });
    expect(new Set(sets.map((s) => s.setId)).size).toBe(sets.length);
  });

  it.each(seeds)('seed %i: 모든 라벨이 스키마 통과', (seed) => {
    for (const set of generateDataset({ seed }).sets) {
      expect(() => claimSetLabelSchema.parse(set)).not.toThrow();
    }
  });

  it.each(seeds)('seed %i: 참조 판정기 결과가 기대 위반과 일치 (단일 결함)', (seed) => {
    const { sets } = generateDataset({ seed });

    sets.forEach((set, index) => {
      expect({ setId: set.setId, violations: referenceViolations(set, sets.slice(0, index), { claimDeadlineYears: DEADLINE_YEARS, autoApproveLimit: LIMIT }) }).toEqual({
        setId: set.setId,
        violations: set.expected.violations,
      });
    });
  });

  it.each(seeds)('seed %i: R-08, R-09 세트는 해당 쌍의 한쪽 값만 어긋남', (seed) => {
    const { sets } = generateDataset({ seed });
    const fieldOf = (set: ClaimSetLabel, type: string, key: string) => {
      const fields: Record<string, unknown> | undefined = set.documents.find((d) => d.fields.type === type)?.fields;
      return fields?.[key];
    };
    for (const set of sets.filter((s) => s.scenario === 'R-08')) {
      const billDate = fieldOf(set, 'ITEMIZED_BILL', 'treatmentDate');
      const receiptDate = fieldOf(set, 'RECEIPT', 'treatmentDate');
      expect(typeof receiptDate === 'string' && typeof billDate === 'string' && receiptDate < billDate).toBe(true);
      expect(fieldOf(set, 'BANK_COPY', 'accountHolder')).toBe(fieldOf(set, 'CLAIM_FORM', 'accountHolder'));
    }
    for (const set of sets.filter((s) => s.scenario === 'R-09')) {
      expect(fieldOf(set, 'BANK_COPY', 'accountHolder')).not.toBe(fieldOf(set, 'CLAIM_FORM', 'accountHolder'));
      expect(fieldOf(set, 'RECEIPT', 'treatmentDate')).toBe(fieldOf(set, 'ITEMIZED_BILL', 'treatmentDate'));
    }
    for (const set of sets.filter((s) => s.scenario !== 'R-08' && s.scenario !== 'R-09')) {
      if (fieldOf(set, 'RECEIPT', 'treatmentDate') !== undefined && fieldOf(set, 'ITEMIZED_BILL', 'treatmentDate') !== undefined) {
        expect(fieldOf(set, 'RECEIPT', 'treatmentDate')).toBe(fieldOf(set, 'ITEMIZED_BILL', 'treatmentDate'));
      }
      // 통장 사본 없음(NO_BANK_COPY)이나 청구서 누락(MISSING_CLAIM_FORM)은 비교 대상 없음
      if (fieldOf(set, 'BANK_COPY', 'accountHolder') !== undefined && fieldOf(set, 'CLAIM_FORM', 'accountHolder') !== undefined) {
        expect(fieldOf(set, 'BANK_COPY', 'accountHolder')).toBe(fieldOf(set, 'CLAIM_FORM', 'accountHolder'));
      }
    }
  });

  it('R-03 세트는 앞선 정상 세트와 서류 필드가 같음', () => {
    const { sets } = generateDataset({ seed: 42 });

    for (const dup of sets.filter((s) => s.scenario === 'R-03')) {
      const original = sets.find((s) => s.setId === dup.expected.duplicateOf);
      expect(original?.scenario).toBe('NORMAL');
      expect(sets.indexOf(original as ClaimSetLabel)).toBeLessThan(sets.indexOf(dup));
      expect(dup.documents.map((d) => d.fields)).toEqual(original?.documents.map((d) => d.fields));
    }
  });

  it('R-02와 R-04는 변형 두 가지가 모두 생성됨', () => {
    const { sets } = generateDataset({ seed: 42, perViolationCount: 10, expansion: NO_EXPANSION });
    const variants = (rule: string) => new Set(sets.filter((s) => s.scenario === rule).map((s) => s.variant));

    expect(variants('R-02')).toEqual(new Set(['MISSING_ITEMIZED_BILL', 'MISSING_RECEIPT']));
    expect(variants('R-04')).toEqual(new Set(['TREATMENT_AFTER_CLAIM', 'DEADLINE_EXCEEDED']));
  });

  it('이름과 기관명은 가짜 음절 풀에서만 생성', () => {
    const name = new RegExp(`^[${SURNAMES.join('')}][${GIVEN_SYLLABLES.join('')}]{2}$`);
    const hospital = new RegExp(`^[${PLACE_SYLLABLES.join('')}]{2}(${DEPARTMENTS.join('|')})의원$`);

    for (const set of generateDataset({ seed: 42 }).sets) {
      for (const { fields } of set.documents) {
        if ('claimant' in fields) expect(fields.claimant).toMatch(name);
        if ('patientName' in fields) expect(fields.patientName).toMatch(name);
        if ('accountHolder' in fields) expect(fields.accountHolder).toMatch(name);
        if ('hospital' in fields) expect(fields.hospital).toMatch(hospital);
      }
    }
  });
});

describe('generateDataset 2차 배치', () => {
  const { sets } = generateDataset({ seed: 42 });
  const fieldsOf = (set: ClaimSetLabel, type: string): Record<string, unknown> | undefined =>
    set.documents.find((d) => d.fields.type === type)?.fields;

  it('기본 설정은 정상 150, 규칙별 10, 2차 배치는 set-0048부터', () => {
    expect(sets).toHaveLength(240);
    expect(sets.filter((s) => s.scenario === 'NORMAL')).toHaveLength(150);
    expect(sets[47]?.setId).toBe('set-0048');
  });

  it.each([1, 7, 42])('seed %i: 2차 배치를 붙여도 1차 배치 세트는 바이트까지 동일', (seed) => {
    const first = generateDataset({ seed, expansion: NO_EXPANSION });
    const full = generateDataset({ seed });

    expect(JSON.stringify(full.sets.slice(0, first.sets.length))).toBe(JSON.stringify(first.sets));
  });

  it('변형 배정이 SPEC 6.2 표와 같음', () => {
    const count = (scenario: string, variant: string) => sets.filter((s) => s.scenario === scenario && s.variant === variant).length;

    for (const variant of ['NEAR_LIMIT', 'AT_LIMIT', 'NEAR_DEADLINE', 'NO_BANK_COPY', 'SMALL_AMOUNT']) {
      expect(count('NORMAL', variant)).toBe(7);
    }
    expect(count('R-02', 'MISSING_CLAIM_FORM')).toBe(3);
    expect(count('R-04', 'DEADLINE_JUST_EXCEEDED')).toBe(3);
    expect(count('R-05', 'JUST_OVER_LIMIT')).toBe(4);
  });

  it('경계 변형 값이 경계 안쪽 또는 바로 바깥', () => {
    const claimAmount = (set: ClaimSetLabel) => fieldsOf(set, 'CLAIM_FORM')?.claimAmount as number;
    const byVariant = (variant: string) => sets.filter((s) => s.variant === variant);

    for (const set of byVariant('AT_LIMIT')) expect(claimAmount(set)).toBe(LIMIT);
    for (const set of byVariant('NEAR_LIMIT')) {
      expect(claimAmount(set)).toBeGreaterThanOrEqual(LIMIT * 0.9);
      expect(claimAmount(set)).toBeLessThan(LIMIT);
    }
    for (const set of byVariant('JUST_OVER_LIMIT')) {
      expect(claimAmount(set)).toBeGreaterThan(LIMIT);
      expect(claimAmount(set)).toBeLessThanOrEqual(LIMIT * 1.01);
    }
    for (const set of [...byVariant('AT_LIMIT'), ...byVariant('NEAR_LIMIT'), ...byVariant('JUST_OVER_LIMIT')]) {
      const items = fieldsOf(set, 'ITEMIZED_BILL')?.items as { amount: number }[];
      expect(items.reduce((sum, item) => sum + item.amount, 0)).toBe(claimAmount(set));
      expect(fieldsOf(set, 'RECEIPT')?.paidAmount).toBe(claimAmount(set));
    }
    for (const set of byVariant('NO_BANK_COPY')) expect(fieldsOf(set, 'BANK_COPY')).toBeUndefined();
    for (const set of byVariant('MISSING_CLAIM_FORM')) expect(fieldsOf(set, 'CLAIM_FORM')).toBeUndefined();
    for (const set of byVariant('SMALL_AMOUNT')) expect(fieldsOf(set, 'ITEMIZED_BILL')?.items).toHaveLength(1);
  });
});

describe('generatorConfigSchema', () => {
  it('SPEC 가안 기본값 적용', () => {
    expect(generatorConfigSchema.parse({ seed: 1 })).toMatchObject({
      claimDeadlineYears: DEADLINE_YEARS,
      autoApproveLimit: LIMIT,
      referenceDate: '2026-11-30',
    });
  });

  it('정상 세트가 위반하게 되는 낮은 한도와 정상 세트 없는 중복 시나리오 거부', () => {
    expect(() => generatorConfigSchema.parse({ seed: 1, autoApproveLimit: 300_000 })).toThrow();
    expect(() => generatorConfigSchema.parse({ seed: 1, normalCount: 0 })).toThrow();
    expect(() => generatorConfigSchema.parse({ seed: Number('abc') })).toThrow();
  });
});
