import type { CurveSeries } from './threshold-curve.js';

// 임계값 곡선 SVG, x 정상 claim 자동 처리율, y 자동 승인 오류율과 95% 상한 (SPEC 6.7)
// 색은 dataviz 기본 팔레트의 검증된 앞 세 슬롯, 식별은 범례와 선 끝 라벨로도 함

const SERIES_COLORS = ['#257de0', '#f47230', '#00b894'] as const;
const TEXT = '#191919';
const TEXT_SECONDARY = '#666666';
const GRID = '#e5e5e5';
const TARGET = '#999999';

export interface CurveChartOptions {
  title: string;
  // y축 상한 비율, 넘는 상한 값은 축 끝에 붙임
  yMax: number;
  // 표시할 임계값 표식
  markThresholds: number[];
  targets: { minAutoNormal: number; maxError: number };
  width?: number;
  height?: number;
}

const MARK_NAMES = ['원', '사각형'] as const;

function pct(rate: number | null): string {
  return rate === null ? '-' : `${(rate * 100).toFixed(1)}%`;
}

// 임계값 표식 모양, 첫째 원, 둘째 사각형, 표면색 테두리로 선과 분리
function markShape(index: number, cx: number, cy: number, color: string, size = 5): string {
  if (index === 0) return `<circle cx="${cx}" cy="${cy}" r="${size}" fill="${color}" stroke="#ffffff" stroke-width="2"/>`;
  return `<rect x="${cx - size}" y="${cy - size}" width="${size * 2}" height="${size * 2}" fill="#ffffff" stroke="${color}" stroke-width="2"/>`;
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function renderCurveSvg(series: readonly CurveSeries[], options: CurveChartOptions): string {
  if (series.length > SERIES_COLORS.length) throw new Error(`곡선 그림은 구성 ${SERIES_COLORS.length}개까지`);
  const width = options.width ?? 1100;
  const height = options.height ?? 600;
  const margin = { top: 64, right: 300, bottom: 64, left: 72 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const x = (rate: number): number => margin.left + rate * plotW;
  const y = (rate: number): number => margin.top + plotH - (Math.min(rate, options.yMax) / options.yMax) * plotH;
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Malgun Gothic, Noto Sans CJK KR, sans-serif">`);
  parts.push(`<rect width="${width}" height="${height}" fill="#ffffff"/>`);
  parts.push(`<text x="${margin.left}" y="32" font-size="20" font-weight="600" fill="${TEXT}">${escapeXml(options.title)}</text>`);

  for (let i = 0; i <= 10; i += 1) {
    const rate = i / 10;
    parts.push(`<line x1="${x(rate)}" y1="${margin.top}" x2="${x(rate)}" y2="${margin.top + plotH}" stroke="${GRID}" stroke-width="1"/>`);
    parts.push(`<text x="${x(rate)}" y="${margin.top + plotH + 22}" font-size="13" text-anchor="middle" fill="${TEXT_SECONDARY}">${i * 10}%</text>`);
  }
  const yStep = options.yMax <= 0.1 ? 0.02 : 0.05;
  for (let rate = 0; rate <= options.yMax + 1e-9; rate += yStep) {
    parts.push(`<line x1="${margin.left}" y1="${y(rate)}" x2="${margin.left + plotW}" y2="${y(rate)}" stroke="${GRID}" stroke-width="1"/>`);
    parts.push(`<text x="${margin.left - 10}" y="${y(rate) + 4}" font-size="13" text-anchor="end" fill="${TEXT_SECONDARY}">${Math.round(rate * 100)}%</text>`);
  }
  parts.push(`<text x="${margin.left + plotW / 2}" y="${height - 16}" font-size="14" text-anchor="middle" fill="${TEXT}">정상 claim 기준 자동 처리율</text>`);
  parts.push(`<text transform="translate(20 ${margin.top + plotH / 2}) rotate(-90)" font-size="14" text-anchor="middle" fill="${TEXT}">자동 승인 오류율 (실선 점추정, 점선 95% 상한)</text>`);

  // 목표선: 자동 처리율 70% 이상, 오류율 2% 이하
  parts.push(`<line x1="${x(options.targets.minAutoNormal)}" y1="${margin.top}" x2="${x(options.targets.minAutoNormal)}" y2="${margin.top + plotH}" stroke="${TARGET}" stroke-width="1.5" stroke-dasharray="6 4"/>`);
  parts.push(`<line x1="${margin.left}" y1="${y(options.targets.maxError)}" x2="${margin.left + plotW}" y2="${y(options.targets.maxError)}" stroke="${TARGET}" stroke-width="1.5" stroke-dasharray="6 4"/>`);
  parts.push(`<text x="${x(options.targets.minAutoNormal) + 6}" y="${margin.top + 14}" font-size="12" fill="${TEXT_SECONDARY}">목표 ${Math.round(options.targets.minAutoNormal * 100)}%</text>`);
  parts.push(`<text x="${margin.left + 6}" y="${y(options.targets.maxError) - 6}" font-size="12" fill="${TEXT_SECONDARY}">목표 ${Math.round(options.targets.maxError * 100)}%</text>`);

  series.forEach((item, index) => {
    const color = SERIES_COLORS[index] ?? TEXT;
    const points = item.points.filter((point) => point.autoNormal.rate !== null && point.autoApproveError.rate !== null);
    const line = (value: (p: (typeof points)[number]) => number) => points.map((p) => `${x(p.autoNormal.rate ?? 0).toFixed(1)},${y(value(p)).toFixed(1)}`).join(' ');
    parts.push(`<polyline points="${line((p) => p.errorUpper95 ?? 0)}" fill="none" stroke="${color}" stroke-width="1.5" stroke-dasharray="4 3" opacity="0.8"/>`);
    parts.push(`<polyline points="${line((p) => p.autoApproveError.rate ?? 0)}" fill="none" stroke="${color}" stroke-width="2"/>`);
    // 같은 위치면 사각형 위에 원이 보이도록 뒤 표식부터 그림
    [...options.markThresholds.entries()].reverse().forEach(([markIndex, threshold]) => {
      const mark = points.find((p) => Math.abs(p.threshold - threshold) < 1e-9);
      if (mark === undefined) return;
      const cx = x(mark.autoNormal.rate ?? 0);
      const cy = y(mark.autoApproveError.rate ?? 0);
      parts.push(markShape(markIndex, cx, cy, color, markIndex === 0 ? 5 : 6));
    });
  });

  // 범례: 구성 선, 임계값 표식 모양, 표식 위치의 수치
  const legendX = margin.left + plotW + 16;
  let ly = margin.top + 8;
  series.forEach((item, index) => {
    const color = SERIES_COLORS[index] ?? TEXT;
    parts.push(`<line x1="${legendX}" y1="${ly}" x2="${legendX + 24}" y2="${ly}" stroke="${color}" stroke-width="3"/>`);
    parts.push(`<text x="${legendX + 30}" y="${ly + 4}" font-size="13" font-weight="600" fill="${TEXT}">${escapeXml(item.label)}</text>`);
    ly += 20;
    options.markThresholds.forEach((threshold, markIndex) => {
      const mark = item.points.find((p) => Math.abs(p.threshold - threshold) < 1e-9);
      if (mark === undefined) return;
      parts.push(markShape(markIndex, legendX + 12, ly - 4, color));
      parts.push(
        `<text x="${legendX + 30}" y="${ly}" font-size="12" fill="${TEXT_SECONDARY}">t=${threshold.toFixed(2)} 자동 ${pct(mark.autoNormal.rate)}, 오류 ${mark.autoApproveError.numerator}/${mark.autoApproveError.denominator}</text>`,
      );
      ly += 18;
    });
    ly += 10;
  });
  parts.push(`<text x="${legendX}" y="${ly + 6}" font-size="12" fill="${TEXT_SECONDARY}">${options.markThresholds.map((t, i) => `${MARK_NAMES[i] ?? '점'} t=${t.toFixed(2)}`).join(', ')}</text>`);
  parts.push(`<text x="${legendX}" y="${ly + 24}" font-size="12" fill="${TEXT_SECONDARY}">y ${Math.round(options.yMax * 100)}% 초과는 축 끝에 붙임</text>`);
  parts.push('</svg>');
  return parts.join('\n');
}
