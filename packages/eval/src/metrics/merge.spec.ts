import { describe, expect, it } from 'vitest';
import { completedSets, MergeConflictError, mergeCases, resumeMismatches } from './merge.js';
import type { ReportMeta } from './report.js';
import type { EvalCase } from './types.js';

function evalCase(setId: string, level: number): EvalCase {
  return {
    setId,
    level,
    route: 'AUTO_APPROVED',
    label: { setId, scenario: 'NORMAL', variant: null, documents: [], expected: { violations: [], route: 'AUTO_APPROVED', duplicateOf: null } },
    documents: [],
  };
}

describe('mergeCases', () => {
  it('세트 ID와 단계 순으로 합친다', () => {
    const merged = mergeCases([evalCase('set-0002', 1), evalCase('set-0002', 2)], [evalCase('set-0001', 2), evalCase('set-0001', 1)]);
    expect(merged.map((c) => `${c.setId}:${c.level}`)).toEqual(['set-0001:1', 'set-0001:2', 'set-0002:1', 'set-0002:2']);
  });

  it('같은 세트와 단계가 겹치면 오류다', () => {
    expect(() => mergeCases([evalCase('set-0001', 1)], [evalCase('set-0001', 1), evalCase('set-0001', 2)])).toThrow(MergeConflictError);
  });
});

describe('completedSets', () => {
  it('고른 단계가 모두 있는 세트만 완료로 본다', () => {
    const previous = [evalCase('set-0001', 1), evalCase('set-0001', 2), evalCase('set-0001', 3), evalCase('set-0002', 1)];
    expect([...completedSets(previous, [1, 2, 3])]).toEqual(['set-0001']);
    expect([...completedSets(previous, [1])].sort()).toEqual(['set-0001', 'set-0002']);
  });
});

describe('resumeMismatches', () => {
  const meta: Pick<ReportMeta, 'mode' | 'dataset' | 'model'> = {
    mode: 'real',
    dataset: {
      version: 'seed42-n240-4b91f2e3',
      split: 'dev',
      seed: 42,
      referenceDate: '2026-11-30',
      scenarioCounts: {},
      evaluatedSets: 10,
      claims: 30,
      documents: 117,
      levels: [1, 2, 3],
      auxiliarySets: [],
    },
    model: { id: 'claude-haiku-5-5', promptVersions: { classify: 'classify-v1', extract: 'extract-v1' } },
  };

  it('조건이 같으면 차이가 없다', () => {
    expect(resumeMismatches(meta, { ...meta, dataset: { ...meta.dataset, evaluatedSets: 40 } })).toEqual([]);
  });

  it('모델이나 프롬프트, 분할이 다르면 차이를 낸다', () => {
    const other = { ...meta, dataset: { ...meta.dataset, split: 'holdout' as const }, model: { id: 'claude-sonnet-5-5', promptVersions: { classify: 'classify-v1', extract: 'extract-v2' } } };
    expect(resumeMismatches(meta, other)).toEqual(['분할 dev != holdout', '모델 ID claude-haiku-5-5 != claude-sonnet-5-5', '추출 프롬프트 extract-v1 != extract-v2']);
  });
});
