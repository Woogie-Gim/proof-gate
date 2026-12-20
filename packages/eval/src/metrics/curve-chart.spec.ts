import { describe, expect, it } from 'vitest';
import { renderCurveSvg } from './curve-chart.js';
import { ratio } from './ratio.js';
import type { CurvePoint, CurveSeries } from './threshold-curve.js';

function point(threshold: number, auto: number, errors: number): CurvePoint {
  return { threshold, autoNormal: ratio(auto, 10), autoAll: ratio(auto, 10), autoApproveError: ratio(errors, 20), errorUpper95: 0.3, falsePositive: ratio(10 - auto, 10), errorDetection: ratio(0, 0), missedViolation: 0, coreMisread: errors };
}

const series: CurveSeries[] = [
  { key: 'a', label: 'A <2회>', points: [point(0.5, 9, 1), point(0.8, 7, 0)] },
  { key: 'b', label: 'B', points: [point(0.5, 8, 0), point(0.8, 6, 0)] },
];

describe('renderCurveSvg', () => {
  it('구성마다 실선과 상한 점선, 범례, 임계값 표식, 목표선', () => {
    const svg = renderCurveSvg(series, { title: '곡선', yMax: 0.1, markThresholds: [0.8], targets: { minAutoNormal: 0.7, maxError: 0.02 } });
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.match(/<polyline/g)).toHaveLength(4);
    expect(svg.match(/t=0.80 자동/g)).toHaveLength(2);
    expect(svg).toContain('t=0.80 자동 70.0%, 오류 0/20');
    expect(svg).toContain('A &lt;2회&gt;');
    expect(svg).toContain('목표 70%');
    expect(svg).toContain('목표 2%');
  });

  it('구성이 셋을 넘으면 오류', () => {
    expect(() => renderCurveSvg([...series, ...series], { title: '', yMax: 0.1, markThresholds: [], targets: { minAutoNormal: 0.7, maxError: 0.02 } })).toThrow('구성 3개까지');
  });
});
