import type { ExtractedDocument } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { generatorConfigSchema } from './config.js';
import { addYears, isAfter } from './dates.js';
import { DEPARTMENTS, GIVEN_SYLLABLES, PLACE_SYLLABLES, SURNAMES } from './fake-data.js';
import { generateDataset } from './generate.js';
import { type ClaimSetLabel, type RuleId, claimSetLabelSchema } from './label-schema.js';

const LIMIT = 1_000_000;
const DEADLINE_YEARS = 3;

type FieldsOf<T extends ExtractedDocument['type']> = Extract<ExtractedDocument, { type: T }>;

function find<T extends ExtractedDocument['type']>(set: ClaimSetLabel, type: T): FieldsOf<T> | undefined {
  return set.documents.find((doc) => doc.fields.type === type)?.fields as FieldsOf<T> | undefined;
}

// 생성기와 독립적으로 SPEC 4절 규칙을 다시 구현한 참조 판정기, 판정에 필요한 서류가 없으면 판정 불가
function referenceViolations(set: ClaimSetLabel, earlier: readonly ClaimSetLabel[]): RuleId[] {
  const claim = find(set, 'CLAIM_FORM');
  const bill = find(set, 'ITEMIZED_BILL');
  const receipt = find(set, 'RECEIPT');
  const violations: RuleId[] = [];

  if (claim && bill) {
    const sum = (bill.items ?? []).reduce((acc, item) => acc + (item.amount ?? 0), 0);
    if (sum !== bill.total || bill.total !== claim.claimAmount) violations.push('R-01');
  }
  if (!claim || !bill || !receipt) violations.push('R-02');

  const key = (s: ClaimSetLabel) => {
    const c = find(s, 'CLAIM_FORM');
    const b = find(s, 'ITEMIZED_BILL');
    return c && b ? [c.claimant, b.treatmentDate, c.claimAmount, b.hospital].join('|') : null;
  };
  const own = key(set);
  if (own !== null && earlier.some((s) => key(s) === own)) violations.push('R-03');

  const treatmentDate = bill?.treatmentDate ?? receipt?.treatmentDate;
  if (claim?.claimDate && treatmentDate) {
    const late = isAfter(treatmentDate, claim.claimDate);
    const overdue = isAfter(claim.claimDate, addYears(treatmentDate, DEADLINE_YEARS));
    if (late || overdue) violations.push('R-04');
  }
  if (claim && (claim.claimAmount ?? 0) > LIMIT) violations.push('R-05');
  if (claim && receipt && claim.claimant !== receipt.patientName) violations.push('R-06');
  if (bill && receipt && bill.hospital !== receipt.hospital) violations.push('R-07');

  return violations;
}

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

    const small = generateDataset({ seed: 7, normalCount: 5 });
    const large = generateDataset({ seed: 7, normalCount: 15 });

    for (const rule of ['R-01', 'R-02', 'R-04', 'R-05', 'R-06', 'R-07']) {
      expect(fieldsOf(large.sets, rule)).toEqual(fieldsOf(small.sets, rule));
    }
  });
});

describe('generateDataset 라벨', () => {
  const seeds = Array.from({ length: 20 }, (_, i) => i + 1);

  it('구성과 매니페스트 개수 일치', () => {
    const { manifest, sets } = generateDataset({ seed: 42, normalCount: 10, perViolationCount: 2 });

    expect(sets).toHaveLength(10 + 7 * 2);
    expect(manifest.setCount).toBe(sets.length);
    expect(manifest.scenarioCounts).toEqual({
      NORMAL: 10, 'R-01': 2, 'R-02': 2, 'R-03': 2, 'R-04': 2, 'R-05': 2, 'R-06': 2, 'R-07': 2,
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
      expect({ setId: set.setId, violations: referenceViolations(set, sets.slice(0, index)) }).toEqual({
        setId: set.setId,
        violations: set.expected.violations,
      });
    });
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
    const { sets } = generateDataset({ seed: 42, perViolationCount: 10 });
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
