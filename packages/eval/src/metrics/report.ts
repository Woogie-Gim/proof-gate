import type { SplitName } from '../dataset/split.js';
import type { Ratio } from './ratio.js';
import type { AutoApproveErrorCase, ClaimStats, EvalMetrics, FieldStats, MisreadFieldStat } from './types.js';

// 평가 리포트 JSON과 마크다운, 상단 재현 정보는 SPEC 6.6

export interface ReportMeta {
  title: string;
  mode: 'mock' | 'real';
  injection: { name: string; seed: number | null; rates: Record<string, number> };
  generatedAt: string;
  gitCommit: string | null;
  dataset: {
    // 평가셋 버전과 분할 (SPEC 6.8)
    version: string;
    split: SplitName;
    seed: number;
    referenceDate: string;
    scenarioCounts: Record<string, number>;
    evaluatedSets: number;
    claims: number;
    documents: number;
    levels: number[];
    auxiliarySets: string[];
  };
  model: { id: string; promptVersions: { classify: string; extract: string } };
  rules: { claimDeadlineYears: number; autoApproveLimit: number };
  confidenceThreshold: number;
  // 신뢰도 구성과 판정 모델, 2026-12-21 이전 리포트에는 없음 (SPEC 6.6, 7.5)
  confidence?: ConfidenceMeta;
  cost: { estimateMaxUsd: number | null; actualUsd: number; llmCalls: number };
  notes: string[];
  // 저장된 claim 원자료로 현재 지표 정의에 맞춰 다시 계산한 시각 (SPEC 6.6 재집계)
  recomputedAt?: string;
  // 실모델 표본 매니페스트와 한도 맞춤 결과 (SPEC 6.6)
  sample?: { name: string; total: number; used: number; excluded: string[] };
  // 실모델 호출 지연과 claim 처리 시간, 단위 ms
  latency?: { callAvgMs: number; callP95Ms: number; callMaxMs: number; claimAvgMs: number; claimMaxMs: number };
  // 실모델 단위 비용
  unitCost?: { perDocumentUsd: number; perClaimUsd: number };
}

export interface ConfidenceMeta {
  preset: string;
  configVersion: string;
  // 판정을 쓰지 않는 구성이면 null
  judge: { model: string; promptVersion: string } | null;
}

// 구성 표시, 기록이 없는 이전 리포트는 판정 끔
export function describeConfidence(confidence: ConfidenceMeta | undefined): string {
  if (confidence === undefined) return '기록 없음 (2026-12-21 이전 실행, 판정 끔)';
  const judge = confidence.judge === null ? '판정 끔' : `판정 ${confidence.judge.model} ${confidence.judge.promptVersion}`;
  return `${confidence.preset} (${confidence.configVersion}), ${judge}`;
}

export interface EvalReport {
  meta: ReportMeta;
  metrics: EvalMetrics;
}

export const HOLDOUT_WARNING = '홀드아웃 결과입니다. 튜닝에 쓰지 않는 최종 측정이며, 이 수치를 보고 임계값, 가중치, 프롬프트를 바꾸지 않습니다(SPEC 6.8).';

// 홀드아웃 리포트는 제목만 봐도 구분되게 접두어를 붙임
export function reportTitle(base: string, split: SplitName): string {
  return split === 'holdout' ? `[홀드아웃] ${base}` : base;
}

export function buildReport(meta: ReportMeta, metrics: EvalMetrics): EvalReport {
  return { meta, metrics };
}

function cell(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'null';
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function markdownTable(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.map(cell).join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

const usd = (value: number) => `$${value.toFixed(6)}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}초`;

function metaSection(meta: ReportMeta): string {
  const { dataset, injection } = meta;
  const rates = Object.entries(injection.rates).map(([kind, rate]) => `${kind} ${rate}`).join(', ');
  const scenarios = Object.entries(dataset.scenarioCounts).map(([scenario, count]) => `${scenario} ${count}`).join(', ');
  return markdownTable(['항목', '값'], [
    ['실행 시각', meta.generatedAt],
    ...(meta.recomputedAt === undefined ? [] : [['재집계 시각 (현재 지표 정의)', meta.recomputedAt]]),
    ['git 커밋', meta.gitCommit ?? '알 수 없음'],
    ['모드', meta.mode === 'mock' ? '모의 제공자' : '실모델'],
    ['주입', injection.seed === null ? injection.name : `${injection.name} (시드 ${injection.seed}, ${rates})`],
    ['평가셋 버전과 분할', `${dataset.version}, ${dataset.split === 'holdout' ? '홀드아웃' : '개발용'}`],
    ['생성 시드와 기준일', `${dataset.seed}, ${dataset.referenceDate}`],
    ['데이터셋 구성 (라벨 전체)', scenarios],
    ['평가 범위', `세트 ${dataset.evaluatedSets}, 단계 ${dataset.levels.map((l) => `L${l}`).join(', ')}, claim ${dataset.claims}, 문서 ${dataset.documents}`],
    ['보조 세트 (지표 제외)', dataset.auxiliarySets.join(', ') || '없음'],
    ['모델 ID', meta.model.id],
    ['프롬프트 버전', `분류 ${meta.model.promptVersions.classify}, 추출 ${meta.model.promptVersions.extract}`],
    ['규칙 설정', `청구 기한 ${meta.rules.claimDeadlineYears}년, 자동 승인 한도 ${meta.rules.autoApproveLimit.toLocaleString('en-US')}원`],
    ['신뢰도 임계값', String(meta.confidenceThreshold)],
    ['신뢰도 구성', describeConfidence(meta.confidence)],
    ['비용', `실비 ${usd(meta.cost.actualUsd)}, 모델 호출 ${meta.cost.llmCalls}건, 예상 최대 ${meta.cost.estimateMaxUsd === null ? '해당 없음' : usd(meta.cost.estimateMaxUsd)}`],
    ...(meta.unitCost === undefined ? [] : [['단위 비용', `문서당 ${usd(meta.unitCost.perDocumentUsd)}, claim당 ${usd(meta.unitCost.perClaimUsd)}`]]),
    ...(meta.latency === undefined
      ? []
      : [[
          '지연 시간',
          `호출 평균 ${seconds(meta.latency.callAvgMs)}, p95 ${seconds(meta.latency.callP95Ms)}, 최대 ${seconds(meta.latency.callMaxMs)}; claim 처리 평균 ${seconds(meta.latency.claimAvgMs)}, 최대 ${seconds(meta.latency.claimMaxMs)}`,
        ]]),
    ...(meta.sample === undefined
      ? []
      : [['실모델 표본', `${meta.sample.name}, ${meta.sample.total}세트 중 앞 ${meta.sample.used}세트 실행${meta.sample.excluded.length > 0 ? ` (한도 맞춤으로 ${meta.sample.excluded.length}세트 제외)` : ''}`]]),
  ]);
}

function summarySection(metrics: EvalMetrics): string {
  const columns = [{ label: '전체', fields: metrics.overall.fields, claims: metrics.overall.claims }, ...metrics.byLevel.map((l) => ({ label: `L${l.level}`, ...l }))];
  const claimRow = (name: string, target: string, pick: (stats: ClaimStats) => Ratio | number) =>
    [name, ...columns.map((c) => { const v = pick(c.claims); return typeof v === 'number' ? String(v) : v.display; }), target];
  const fieldRow = (name: string, target: string, pick: (stats: FieldStats) => Ratio) => [name, ...columns.map((c) => pick(c.fields).display), target];
  return markdownTable(['지표', ...columns.map((c) => c.label), '목표 (가안)'], [
    claimRow('평가 claim 수', '-', (s) => s.claims),
    claimRow('자동 처리율 (정상 claim 기준)', '70% 이상', (s) => s.autoProcessingNormal),
    claimRow('자동 처리율 (전체 claim 기준)', '-', (s) => s.autoProcessing),
    claimRow('오류 탐지율', '90% 이상', (s) => s.errorDetection),
    claimRow('정상 세트 오탐률', '-', (s) => s.falsePositive),
    claimRow('자동 승인 오류율 (핵심 필드 기준)', '2% 이하', (s) => s.autoApproveError),
    claimRow('  위반 놓침', '-', (s) => s.missedViolation),
    claimRow('  핵심 필드 오독', '-', (s) => s.coreMisread),
    claimRow('  둘 다 해당', '-', (s) => s.bothErrors),
    claimRow('비핵심 필드 오독률 (보조)', '-', (s) => s.nonCoreMisread),
    claimRow('자동 승인 오류율 v1 (비교용, 전 필드)', '-', (s) => s.autoApproveErrorV1),
    fieldRow('필드 정확도', '95% 이상', (s) => s.accuracy),
    fieldRow('null 비율', '-', (s) => s.nullRate),
    fieldRow('문서 분류 정확도', '-', (s) => s.classification),
  ]);
}

function errorRows(errors: AutoApproveErrorCase[]): string[][] {
  return errors.map((error) => [
    error.setId,
    `L${error.level}`,
    error.scenario,
    error.kinds.map((kind) => (kind === 'MISSED_VIOLATION' ? '위반 놓침' : '핵심 필드 오독')).join(', ') || '비핵심 필드 오독',
    error.misreads
      .map((m) => `${m.docId.replace(/^set-\d{4}-/, '')}.${m.field}${m.weight === 'NON_CORE' ? ' (비핵심)' : ''}: ${JSON.stringify(m.expected)} → ${JSON.stringify(m.actual)}`)
      .join('; ') || '-',
    [...new Set(error.misreads.flatMap((m) => m.injected))].join(', ') || '-',
  ]);
}

function fieldDistributionRows(stats: MisreadFieldStat[]): string[][] {
  const pairs = (record: Record<string, number>) => Object.entries(record).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}`).join(', ');
  return stats.map((s) => [s.documentType, s.field, s.weight === 'CORE' ? '핵심' : '비핵심', String(s.claims), pairs(s.byLevel), pairs(s.byInjected)]);
}

export function renderMarkdown(report: EvalReport): string {
  const { meta, metrics } = report;
  const sections = [
    `# ${meta.title}`,
    ...(meta.dataset.split === 'holdout' ? [`> ${HOLDOUT_WARNING}`] : []),
    '지표 정의는 docs/SPEC.md 6.5, 실행 방식은 6.6을 따릅니다. 분모가 0인 비율은 "해당 없음"으로 표시합니다.',
    '## 재현 정보',
    metaSection(meta),
    '## 요약',
    summarySection(metrics),
    '## 문서 유형별',
    markdownTable(['유형', '문서', '분류 정확도', '필드 정확도', 'null 비율'], metrics.byDocumentType.map((t) => [t.type, String(t.documents), t.classification.display, t.accuracy.display, t.nullRate.display])),
    '## 규칙별 탐지',
    markdownTable(['규칙', '분기 탐지율 (NEEDS_REVIEW)', '사유 일치율 (사유에 규칙 ID)'], metrics.byRule.map((r) => [r.ruleId, r.routed.display, r.reasonMatched.display])),
    '## 잘못된 자동 승인',
    metrics.autoApproveErrors.length === 0
      ? '없음'
      : markdownTable(['세트', '단계', '시나리오', '오류 종류', '틀린 필드 (정답 → 채택 값)', '주입'], errorRows(metrics.autoApproveErrors)),
    '## 비핵심 필드만 틀린 자동 승인 (자동 승인 오류 아님)',
    metrics.nonCoreMisreads.length === 0
      ? '없음'
      : markdownTable(['세트', '단계', '시나리오', '오류 종류', '틀린 필드 (정답 → 채택 값)', '주입'], errorRows(metrics.nonCoreMisreads)),
    '## 자동 승인 claim의 틀린 필드 분포',
    metrics.autoApproveErrorFields.length === 0
      ? '없음'
      : markdownTable(['문서 유형', '필드', '구분', 'claim', '단계별', '주입 종류별'], fieldDistributionRows(metrics.autoApproveErrorFields)),
  ];
  if (meta.notes.length > 0) {
    sections.push('## 참고', meta.notes.map((note) => `- ${note}`).join('\n'));
  }
  return `${sections.join('\n\n')}\n`;
}
