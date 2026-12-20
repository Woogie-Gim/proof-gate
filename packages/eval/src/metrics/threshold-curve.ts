import { clopperPearsonUpper } from './clopper-pearson.js';
import { computeMetrics } from './compute.js';
import type { Ratio } from './ratio.js';
import type { EvalCase } from './types.js';

// 신뢰도 임계값 곡선과 후보 구간, 임계값마다 다시 분기한 claim으로 지표 계산 (SPEC 6.7)

export interface CurvePoint {
  threshold: number;
  // 정상 claim 기준 자동 처리율
  autoNormal: Ratio;
  // 전체 claim 기준 자동 처리율
  autoAll: Ratio;
  // 자동 승인 오류율 (핵심 필드 기준, 6.5)
  autoApproveError: Ratio;
  // 자동 승인 오류율의 클로퍼 피어슨 단측 95% 상한
  errorUpper95: number | null;
  falsePositive: Ratio;
  errorDetection: Ratio;
  missedViolation: number;
  coreMisread: number;
}

export interface CurveSeries {
  key: string;
  label: string;
  points: CurvePoint[];
}

export interface CandidateRule {
  maxError: number;
  minAutoNormal: number;
  // 이 값 이하 임계값은 후보에서 제외, 판정 없음(0.5) 필드가 통과하지 않게 함
  thresholdAbove: number;
}

export interface CandidateInterval {
  from: number;
  to: number;
  points: CurvePoint[];
}

export const DEFAULT_CANDIDATE_RULE: CandidateRule = { maxError: 0.02, minAutoNormal: 0.7, thresholdAbove: 0.5 };

export function curvePoint(threshold: number, cases: readonly EvalCase[]): CurvePoint {
  const { claims } = computeMetrics(cases).overall;
  return {
    threshold,
    autoNormal: claims.autoProcessingNormal,
    autoAll: claims.autoProcessing,
    autoApproveError: claims.autoApproveError,
    errorUpper95: clopperPearsonUpper(claims.autoApproveError.numerator, claims.autoApproveError.denominator),
    falsePositive: claims.falsePositive,
    errorDetection: claims.errorDetection,
    missedViolation: claims.missedViolation.numerator,
    coreMisread: claims.coreMisread.numerator,
  };
}

// 0부터 1까지 step 간격, 부동소수 누적 오차를 없애려고 정수 배로 계산
export function thresholdGrid(step = 0.02): number[] {
  const count = Math.round(1 / step);
  return Array.from({ length: count + 1 }, (_, index) => Math.round(index * step * 1e6) / 1e6);
}

export function sweepThresholds(thresholds: readonly number[], casesAt: (threshold: number) => EvalCase[]): CurvePoint[] {
  return [...new Set(thresholds)].sort((a, b) => a - b).map((threshold) => curvePoint(threshold, casesAt(threshold)));
}

// 점추정 기준, 자동 승인이 0건인 점은 오류율이 없으므로 후보가 아님, 하한 이하 임계값도 제외
export function meetsCandidate(point: CurvePoint, rule: CandidateRule = DEFAULT_CANDIDATE_RULE): boolean {
  const error = point.autoApproveError.rate;
  const auto = point.autoNormal.rate;
  return point.threshold > rule.thresholdAbove && error !== null && auto !== null && error <= rule.maxError && auto >= rule.minAutoNormal;
}

// 조건을 만족하는 연속된 점을 구간으로 묶음
export function candidateIntervals(points: readonly CurvePoint[], rule: CandidateRule = DEFAULT_CANDIDATE_RULE): CandidateInterval[] {
  const intervals: CandidateInterval[] = [];
  let current: CurvePoint[] = [];
  const flush = (): void => {
    const first = current[0];
    const last = current[current.length - 1];
    if (first !== undefined && last !== undefined) intervals.push({ from: first.threshold, to: last.threshold, points: current });
    current = [];
  };
  for (const point of [...points].sort((a, b) => a.threshold - b.threshold)) {
    if (meetsCandidate(point, rule)) current.push(point);
    else flush();
  }
  flush();
  return intervals;
}

export function pointAt(points: readonly CurvePoint[], threshold: number): CurvePoint | undefined {
  return points.find((point) => Math.abs(point.threshold - threshold) < 1e-9);
}

export interface CurveReportMeta {
  title: string;
  generatedAt: string;
  gitCommit: string;
  inputs: string[];
  notes: string[];
}

export interface CurveReport {
  meta: CurveReportMeta;
  rule: CandidateRule;
  // 표에 보일 임계값
  tableThresholds: number[];
  // 구성 비교 표의 기준 임계값
  compareAt: number[];
  series: CurveSeries[];
  // 호출자가 만든 부가 절 (정합성 확인, 사례 추적 등)
  sections: { title: string; body: string }[];
}

function pct(value: number | null): string {
  return value === null ? '해당 없음' : `${(value * 100).toFixed(1)}%`;
}

function formatInterval(interval: CandidateInterval): string {
  const errors = interval.points.map((point) => point.autoApproveError);
  const autos = interval.points.map((point) => point.autoNormal.rate ?? 0);
  const uppers = interval.points.map((point) => point.errorUpper95 ?? 1);
  const range = interval.from === interval.to ? interval.from.toFixed(2) : `${interval.from.toFixed(2)}~${interval.to.toFixed(2)}`;
  return `${range} (정상 자동 처리율 ${pct(Math.min(...autos))}~${pct(Math.max(...autos))}, 오류 ${Math.min(...errors.map((e) => e.numerator))}~${Math.max(...errors.map((e) => e.numerator))}건, 95% 상한 ${pct(Math.min(...uppers))}~${pct(Math.max(...uppers))})`;
}

export function renderCurveMarkdown(report: CurveReport): string {
  const lines: string[] = [`# ${report.meta.title}`, ''];
  lines.push(`생성 ${report.meta.generatedAt}, 커밋 ${report.meta.gitCommit}`, '');
  lines.push('입력', '', ...report.meta.inputs.map((input) => `- ${input}`), '');
  if (report.meta.notes.length > 0) lines.push('참고', '', ...report.meta.notes.map((note) => `- ${note}`), '');

  lines.push(`## 구성 비교 (임계값 ${report.compareAt.map((t) => t.toFixed(2)).join(', ')})`, '');
  lines.push('| 구성 | 임계값 | 정상 자동 처리율 | 자동 승인 오류율 | 95% 상한 | 위반 놓침, 핵심 오독 | 정상 오탐률 | 오류 탐지율 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const series of report.series) {
    for (const threshold of report.compareAt) {
      const point = pointAt(series.points, threshold);
      if (point === undefined) continue;
      lines.push(
        `| ${series.label} | ${threshold.toFixed(2)} | ${point.autoNormal.display} | ${point.autoApproveError.display} | ${pct(point.errorUpper95)} | ${point.missedViolation}, ${point.coreMisread} | ${point.falsePositive.display} | ${point.errorDetection.display} |`,
      );
    }
  }
  lines.push('');

  lines.push(`## 후보 구간 (임계값 ${report.rule.thresholdAbove.toFixed(2)} 초과, 점추정 오류율 ${pct(report.rule.maxError)} 이하, 정상 자동 처리율 ${pct(report.rule.minAutoNormal)} 이상)`, '');
  lines.push(`임계값 ${report.rule.thresholdAbove.toFixed(2)} 이하에서는 판정 없음(0.5) 필드도 통과하므로 후보에서 뺍니다. 상한은 후보 판정에 쓰지 않고 병기합니다. 자동 승인 n건에서 오류가 0건이어도 95% 상한은 약 3/n이라, 2% 이하를 보이려면 오류 0건 기준 자동 승인 약 150건 이상이 필요합니다.`, '');
  lines.push('| 구성 | 후보 구간 |', '| --- | --- |');
  for (const series of report.series) {
    const intervals = candidateIntervals(series.points, report.rule);
    lines.push(`| ${series.label} | ${intervals.length === 0 ? '없음' : intervals.map(formatInterval).join('; ')} |`);
  }
  lines.push('');

  for (const series of report.series) {
    lines.push(`## 곡선: ${series.label}`, '');
    lines.push('| 임계값 | 정상 자동 처리율 | 전체 자동 처리율 | 자동 승인 오류율 | 95% 상한 | 정상 오탐률 |', '| --- | --- | --- | --- | --- | --- |');
    for (const threshold of report.tableThresholds) {
      const point = pointAt(series.points, threshold);
      if (point === undefined) continue;
      lines.push(`| ${threshold.toFixed(2)} | ${point.autoNormal.display} | ${point.autoAll.display} | ${point.autoApproveError.display} | ${pct(point.errorUpper95)} | ${point.falsePositive.display} |`);
    }
    lines.push('');
  }

  for (const section of report.sections) lines.push(`## ${section.title}`, '', section.body, '');
  return lines.join('\n');
}
