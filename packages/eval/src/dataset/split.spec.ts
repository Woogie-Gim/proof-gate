import { describe, expect, it } from 'vitest';
import { generateDataset } from '../generate.js';
import { RULE_IDS } from '../label-schema.js';
import { SplitConstraintError, assignSplits } from './split.js';

describe('assignSplits', () => {
  const { sets } = generateDataset({ seed: 42 });

  it('같은 입력과 시드면 같은 분할 (결정성)', () => {
    expect([...assignSplits(sets, { seed: 42 })]).toEqual([...assignSplits(sets, { seed: 42 })]);
    expect([...assignSplits(sets, { seed: 42 })]).toEqual([...assignSplits(structuredClone(sets), { seed: 42 })]);
  });

  it('입력 순서가 바뀌어도 세트별 분할은 같음', () => {
    const forward = assignSplits(sets, { seed: 42 });
    const reversed = assignSplits([...sets].reverse(), { seed: 42 });

    for (const set of sets) expect(reversed.get(set.setId)).toBe(forward.get(set.setId));
  });

  it('분할 시드가 다르면 분할이 다름', () => {
    const a = assignSplits(sets, { seed: 42 });
    const b = assignSplits(sets, { seed: 43 });

    expect(sets.some((set) => a.get(set.setId) !== b.get(set.setId))).toBe(true);
  });

  it('모든 세트가 정확히 한쪽에만 들어가고 문서 ID도 겹치지 않음', () => {
    const split = assignSplits(sets, { seed: 42 });
    const docsOf = (name: string) => new Set(sets.filter((s) => split.get(s.setId) === name).flatMap((s) => s.documents.map((d) => d.docId)));

    expect(split.size).toBe(sets.length);
    expect([...split.values()].every((v) => v === 'dev' || v === 'holdout')).toBe(true);
    const dev = docsOf('dev');
    expect([...docsOf('holdout')].filter((id) => dev.has(id))).toEqual([]);
  });

  it('R-03 세트는 원 세트와 같은 쪽', () => {
    const split = assignSplits(sets, { seed: 42 });

    for (const set of sets.filter((s) => s.scenario === 'R-03')) {
      expect(split.get(set.setId)).toBe(split.get(set.expected.duplicateOf ?? ''));
    }
  });

  it('규칙별 홀드아웃 3 이상, 개발 5 이상, 전체 홀드아웃 약 30%', () => {
    const split = assignSplits(sets, { seed: 42 });

    for (const rule of RULE_IDS) {
      const ruleSets = sets.filter((s) => s.scenario === rule);
      const holdout = ruleSets.filter((s) => split.get(s.setId) === 'holdout').length;
      expect(holdout).toBeGreaterThanOrEqual(3);
      expect(ruleSets.length - holdout).toBeGreaterThanOrEqual(5);
    }
    const holdoutTotal = [...split.values()].filter((v) => v === 'holdout').length;
    expect(holdoutTotal / sets.length).toBeCloseTo(0.3, 1);
  });

  it('규칙별 최소를 채울 수 없으면 오류', () => {
    const small = generateDataset({ seed: 42, expansion: { normalCount: 0, perViolationCount: 0 } }).sets;

    expect(() => assignSplits(small, { seed: 42 })).toThrow(SplitConstraintError);
  });

  it('R-03 원 세트가 입력에 없으면 오류', () => {
    expect(() => assignSplits(sets.filter((s) => s.scenario !== 'NORMAL'), { seed: 42 })).toThrow(SplitConstraintError);
  });
});
