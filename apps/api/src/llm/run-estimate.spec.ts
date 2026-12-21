import { describe, expect, it } from 'vitest';
import { costliestField, documentEstimate, judgeFieldsPerDocument, sumSteps, totalOf } from './run-estimate';

const JUDGE_ESTIMATE = { fieldsPerDocument: { '1': 0.02, '2': 0.036, '3': 0.163 } };
const classify = { calibrated: 0.0002, worst: 0.001 };
const extract = { calibrated: 0.0004, worst: 0.002 };
const judgeField = { calibrated: 0.011, worst: 0.05 };

describe('run-estimate', () => {
  it('단계별 문서당 불일치 필드 수, 판정을 쓰지 않으면 0, 없는 단계는 오류', () => {
    expect(judgeFieldsPerDocument(JUDGE_ESTIMATE, 1)).toBe(0.02);
    expect(judgeFieldsPerDocument(JUDGE_ESTIMATE, 3)).toBe(0.163);
    expect(judgeFieldsPerDocument(null, 3)).toBe(0);
    expect(() => judgeFieldsPerDocument(JUDGE_ESTIMATE, 4)).toThrow('L4');
  });

  it('L3 문서 판정 기준 추정은 필드 비용 x 0.163, 최악은 x 2시도', () => {
    const estimate = documentEstimate(classify, extract, judgeField, judgeFieldsPerDocument(JUDGE_ESTIMATE, 3));
    expect(estimate.judge.cost).toBeCloseTo(0.011 * 0.163, 12);
    expect(estimate.judge.maxCost).toBeCloseTo(0.05 * 2 * 0.163, 12);
    expect(estimate.classify).toEqual({ cost: 0.0002, maxCost: 0.002 });
    expect(estimate.extract).toEqual({ cost: 0.0008, maxCost: 0.008 });
  });

  it('판정 끔이면 판정 비용 0이고 합계는 분류와 추출만', () => {
    const off = documentEstimate(classify, extract, null, 0);
    expect(off.judge).toEqual({ cost: 0, maxCost: 0 });
    expect(totalOf(off).cost).toBeCloseTo(0.001, 12);
    expect(totalOf(off).maxCost).toBeCloseTo(0.01, 12);
  });

  it('단계별 합과 전체 합이 같음', () => {
    const docs = [1, 2, 3].map((level) => documentEstimate(classify, extract, judgeField, judgeFieldsPerDocument(JUDGE_ESTIMATE, level)));
    const byStep = sumSteps(docs);
    expect(byStep.judge.cost).toBeCloseTo(0.011 * (0.02 + 0.036 + 0.163), 12);
    expect(totalOf(byStep).cost).toBeCloseTo(docs.reduce((sum, doc) => sum + totalOf(doc).cost, 0), 12);
  });

  it('판정 필드는 기준 비용이 가장 큰 필드, 같으면 앞선 필드', () => {
    const costs = [
      { field: 'accountHolder', cost: { calibrated: 0.01, worst: 0.05 } },
      { field: 'items', cost: { calibrated: 0.012, worst: 0.05 } },
      { field: 'total', cost: { calibrated: 0.012, worst: 0.05 } },
    ];
    expect(costliestField(costs).field).toBe('items');
    expect(() => costliestField([])).toThrow();
  });
});
