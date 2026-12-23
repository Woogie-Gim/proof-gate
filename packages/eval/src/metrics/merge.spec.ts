import { describe, expect, it } from 'vitest';
import { MergeConflictError, mergeCases, pendingSetsByLevel, resumeMismatches } from './merge.js';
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

describe('pendingSetsByLevel', () => {
  // L1은 모두 끝나고 L2 도중 멈춘 실행
  const previous = [evalCase('set-0001', 1), evalCase('set-0002', 1), evalCase('set-0001', 2)];

  it('단계마다 끝나지 않은 세트만 남긴다', () => {
    expect(pendingSetsByLevel(previous, ['set-0001', 'set-0002'], [1, 2, 3])).toEqual(new Map([[1, []], [2, ['set-0002']], [3, ['set-0001', 'set-0002']]]));
  });

  it('남은 것만 실행하면 겹침 없이 전체가 채워진다', () => {
    const next = [...pendingSetsByLevel(previous, ['set-0001', 'set-0002'], [1, 2, 3])].flatMap(([level, ids]) => ids.map((id) => evalCase(id, level)));
    expect(mergeCases(previous, next)).toHaveLength(6);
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

  it('신뢰도 구성이 다르거나 이전 실행에 구성 기록이 없으면(판정 끔) 차이를 낸다', () => {
    const c = { preset: 'C', configVersion: 'confidence-v2', judge: { model: 'claude-opus-5-5', promptVersion: 'judge-v1' } };
    const withC = { ...meta, confidence: c };
    expect(resumeMismatches(withC, withC)).toEqual([]);
    expect(resumeMismatches(meta, withC)).toEqual(['신뢰도 구성 기록 없음 (2026-12-21 이전 실행, 판정 끔) != C (confidence-v2), 판정 claude-opus-5-5 judge-v1']);
    expect(resumeMismatches(withC, { ...meta, confidence: { ...c, judge: { ...c.judge, model: 'claude-sonnet-5-5' } } })).toHaveLength(1);
    expect(resumeMismatches(withC, { ...meta, confidence: { preset: 'A', configVersion: 'confidence-v2-A', judge: null } })).toEqual(['신뢰도 구성 C (confidence-v2), 판정 claude-opus-5-5 judge-v1 != A (confidence-v2-A), 판정 끔']);
  });
});
