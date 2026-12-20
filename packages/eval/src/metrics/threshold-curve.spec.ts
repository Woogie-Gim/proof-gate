import type { ClaimForm, Receipt } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import type { ClaimSetLabel } from '../label-schema.js';
import { ratio } from './ratio.js';
import {
  candidateIntervals,
  type CurvePoint,
  curvePoint,
  meetsCandidate,
  renderCurveMarkdown,
  sweepThresholds,
  thresholdGrid,
} from './threshold-curve.js';
import type { EvalCase } from './types.js';

const claimForm: ClaimForm = { type: 'CLAIM_FORM', claimant: '김하늘', claimDate: '2026-11-20', claimAmount: 48000, accountHolder: '김하늘' };
const receipt: Receipt = { type: 'RECEIPT', hospital: '가온의원', treatmentDate: '2026-11-15', patientName: '김하늘', paidAmount: 48000 };

function normalCase(setId: string, confidence: number, threshold: number, wrong = false): EvalCase {
  const label: ClaimSetLabel = {
    setId,
    scenario: 'NORMAL',
    variant: null,
    documents: [
      { docId: `${setId}-CLAIM_FORM`, fields: claimForm },
      { docId: `${setId}-RECEIPT`, fields: receipt },
    ],
    expected: { violations: [], route: 'AUTO_APPROVED', duplicateOf: null },
  };
  return {
    setId,
    level: 1,
    label,
    route: confidence < threshold ? 'NEEDS_REVIEW' : 'AUTO_APPROVED',
    documents: [
      { docId: `${setId}-CLAIM_FORM`, predictedType: 'CLAIM_FORM', fields: wrong ? { ...claimForm, claimant: '김하늬' } : claimForm, reasons: [], injected: [] },
      { docId: `${setId}-RECEIPT`, predictedType: 'RECEIPT', fields: receipt, reasons: [], injected: [] },
    ],
  };
}

function point(threshold: number, errors: number, approved: number, auto: number): CurvePoint {
  return {
    threshold,
    autoNormal: ratio(auto, 10),
    autoAll: ratio(auto, 10),
    autoApproveError: ratio(errors, approved),
    errorUpper95: null,
    falsePositive: ratio(10 - auto, 10),
    errorDetection: ratio(0, 0),
    missedViolation: 0,
    coreMisread: errors,
  };
}

describe('threshold-curve', () => {
  it('격자는 0부터 1까지 누적 오차 없이', () => {
    const grid = thresholdGrid(0.02);
    expect(grid).toHaveLength(51);
    expect(grid[40]).toBe(0.8);
    expect(grid.at(-1)).toBe(1);
  });

  it('임계값을 올리면 자동 처리가 줄고 낮은 신뢰도의 오독 claim이 빠짐', () => {
    // 신뢰도 0.9 정상 3건, 0.7 오독 1건
    const casesAt = (t: number) => [normalCase('a', 0.9, t), normalCase('b', 0.9, t), normalCase('c', 0.9, t), normalCase('d', 0.7, t, true)];
    const [low, high] = sweepThresholds([0.8, 0.5], casesAt);
    expect(low?.threshold).toBe(0.5);
    expect(low?.autoNormal.display).toBe('100.0% (4/4)');
    expect(low?.autoApproveError.numerator).toBe(1);
    expect(high?.autoNormal.display).toBe('75.0% (3/4)');
    expect(high?.autoApproveError.numerator).toBe(0);
    expect(high?.errorUpper95).toBeCloseTo(1 - 0.05 ** (1 / 3), 6);
  });

  it('후보는 임계값 0.5 초과, 점추정 오류율 2% 이하, 정상 자동 처리율 70% 이상, 자동 승인 0건은 제외', () => {
    expect(meetsCandidate(point(0.8, 0, 50, 7))).toBe(true);
    expect(meetsCandidate(point(0.8, 0, 50, 6))).toBe(false);
    expect(meetsCandidate(point(0.8, 2, 50, 9))).toBe(false);
    expect(meetsCandidate(point(0.8, 1, 50, 9))).toBe(true);
    expect(meetsCandidate(point(1, 0, 0, 0))).toBe(false);
    expect(meetsCandidate(point(0.5, 0, 50, 9))).toBe(false);
    expect(meetsCandidate(point(0.52, 0, 50, 9))).toBe(true);
  });

  it('연속된 후보 점을 구간으로 묶음', () => {
    const points = [point(0.7, 2, 50, 9), point(0.8, 1, 50, 9), point(0.82, 0, 48, 8), point(0.84, 0, 40, 6), point(0.9, 0, 40, 7)];
    expect(candidateIntervals(points).map(({ from, to }) => [from, to])).toEqual([
      [0.8, 0.82],
      [0.9, 0.9],
    ]);
  });

  it('마크다운에 구성 비교, 후보 구간, 곡선 표', () => {
    const markdown = renderCurveMarkdown({
      meta: { title: '곡선', generatedAt: 't', gitCommit: 'c', inputs: ['입력'], notes: [] },
      rule: { maxError: 0.02, minAutoNormal: 0.7, thresholdAbove: 0.5 },
      tableThresholds: [0.8],
      compareAt: [0.8],
      series: [{ key: 'a', label: 'A', points: [point(0.8, 0, 50, 8)] }],
      sections: [{ title: '추가', body: '본문' }],
    });
    expect(markdown).toContain('| A | 0.80 | 80.0% (8/10) | 0.0% (0/50)');
    expect(markdown).toContain('| A | 0.80 (정상 자동 처리율 80.0%~80.0%');
    expect(markdown).toContain('## 추가');
  });

  it('curvePoint는 computeMetrics의 정상 claim 기준 지표를 씀', () => {
    const result = curvePoint(0.8, [normalCase('a', 0.9, 0.8)]);
    expect(result.autoNormal.display).toBe('100.0% (1/1)');
    expect(result.falsePositive.display).toBe('0.0% (0/1)');
  });
});
