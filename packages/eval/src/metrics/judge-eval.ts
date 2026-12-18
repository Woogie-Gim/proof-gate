import type { MismatchField } from './analysis.js';
import { sameValue } from './field-compare.js';
import { type Ratio, ratioOf } from './ratio.js';
import { markdownTable } from './report.js';

// 실모델 불일치 필드 재판정 집계 (SPEC 6.7 판정 신호 실모델 검증)

// 오독이 지급에 직접 닿는 필드와 실측 오독이 많은 필드를 먼저 판정
const FIELD_PRIORITY = ['maskedAccountNumber', 'accountHolder', 'claimant', 'patientName', 'hospital', 'items'];

function fieldRank(field: string): number {
  const index = FIELD_PRIORITY.indexOf(field);
  return index === -1 ? FIELD_PRIORITY.length : index;
}

// 판정 순서: 열화 단계 높은 순, 필드 우선순위, 세트, 문서 순
export function prioritizeMismatches(list: readonly MismatchField[]): MismatchField[] {
  return [...list].sort(
    (a, b) => b.level - a.level || fieldRank(a.field) - fieldRank(b.field) || a.setId.localeCompare(b.setId) || a.docId.localeCompare(b.docId),
  );
}

export type JudgeTrialOutcome = 'ADOPTED_RUN1' | 'ADOPTED_RUN2' | 'REJECTED' | 'FAILED';

// 필드 1건 판정 결과, costUsd와 latencyMs는 형식 재시도를 포함한 그 필드의 호출 합
export interface JudgeTrial extends MismatchField {
  ok: boolean;
  value: unknown;
  attempts: number;
  outcome: JudgeTrialOutcome;
  costUsd: number;
  latencyMs: number;
  outputTokens: number;
}

export interface JudgeGroupSummary {
  trials: number;
  // 판정 값이 정답과 같음
  judgeCorrect: Ratio;
  // 한 회차가 정답인 필드 중 정답 회차를 채택
  recovered: Ratio;
  // 채택했지만 채택 값이 오답 (틀린 값 채택)
  adoptedWrong: number;
  // 두 회차 모두 오답인 필드 중 불채택 (null 취급으로 검수에 보냄)
  blockedBothWrong: Ratio;
  // 한 회차가 정답인데 불채택이나 실패 (검수로 가므로 오류는 아니지만 회수 실패)
  missedRecoverable: number;
  failed: number;
}

export interface JudgeSummary extends JudgeGroupSummary {
  byLevel: { level: number; summary: JudgeGroupSummary }[];
  costUsd: number;
  latencyMs: { mean: number; p95: number; max: number };
  outputTokens: { mean: number; p95: number; max: number };
}

function adoptedCorrect(trial: JudgeTrial): boolean | null {
  if (trial.outcome === 'ADOPTED_RUN1') return trial.run1Correct;
  if (trial.outcome === 'ADOPTED_RUN2') return trial.run2Correct;
  return null;
}

function summarizeGroup(trials: readonly JudgeTrial[]): JudgeGroupSummary {
  const recoverable = trials.filter((t) => t.run1Correct || t.run2Correct);
  const bothWrong = trials.filter((t) => !t.run1Correct && !t.run2Correct);
  return {
    trials: trials.length,
    judgeCorrect: ratioOf(trials, (t) => t.ok && t.value !== null && sameValue(t.expected, t.value)),
    recovered: ratioOf(recoverable, (t) => adoptedCorrect(t) === true),
    adoptedWrong: trials.filter((t) => adoptedCorrect(t) === false).length,
    blockedBothWrong: ratioOf(bothWrong, (t) => t.outcome === 'REJECTED' || t.outcome === 'FAILED'),
    missedRecoverable: recoverable.filter((t) => adoptedCorrect(t) !== true).length,
    failed: trials.filter((t) => t.outcome === 'FAILED').length,
  };
}

// 가장 가까운 순위 분위수, 빈 배열은 0
function nearestRank(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? 0 : (sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? 0);
}

function spread(values: readonly number[]): { mean: number; p95: number; max: number } {
  const mean = values.length === 0 ? 0 : Math.round(values.reduce((sum, v) => sum + v, 0) / values.length);
  return { mean, p95: nearestRank(values, 0.95), max: values.length === 0 ? 0 : Math.max(...values) };
}

export function summarizeJudge(trials: readonly JudgeTrial[]): JudgeSummary {
  const levels = [...new Set(trials.map((t) => t.level))].sort((a, b) => a - b);
  return {
    ...summarizeGroup(trials),
    byLevel: levels.map((level) => ({ level, summary: summarizeGroup(trials.filter((t) => t.level === level)) })),
    costUsd: Math.round(trials.reduce((sum, t) => sum + t.costUsd, 0) * 1e6) / 1e6,
    latencyMs: spread(trials.map((t) => t.latencyMs)),
    outputTokens: spread(trials.map((t) => t.outputTokens)),
  };
}

export interface JudgeReportMeta {
  model: string;
  promptVersion: string;
  generatedAt: string;
  gitCommit: string | null;
  source: string;
  candidates: number;
  limitUsd: number;
  stopped: string | null;
}

function show(value: unknown): string {
  return JSON.stringify(value) ?? 'null';
}

const OUTCOME_LABEL: Record<JudgeTrialOutcome, string> = {
  ADOPTED_RUN1: '1회차 채택',
  ADOPTED_RUN2: '2회차 채택',
  REJECTED: '불채택',
  FAILED: '형식 위반',
};

export function renderJudgeMarkdown(meta: JudgeReportMeta, summary: JudgeSummary, trials: readonly JudgeTrial[]): string {
  const groupRow = (name: string, s: JudgeGroupSummary): string[] => [
    name,
    String(s.trials),
    s.judgeCorrect.display,
    s.recovered.display,
    String(s.adoptedWrong),
    s.blockedBothWrong.display,
    String(s.missedRecoverable),
    String(s.failed),
  ];
  const lines = [
    '# 불일치 필드 대형 모델 판정 실모델 검증',
    '',
    markdownTable(
      ['항목', '값'],
      [
        ['판정 모델', meta.model],
        ['판정 프롬프트', meta.promptVersion],
        ['실행 시각', meta.generatedAt],
        ['git 커밋', meta.gitCommit ?? '-'],
        ['입력', meta.source],
        ['판정 필드', `${trials.length} / 후보 ${meta.candidates}`],
        ['실행 한도', `$${meta.limitUsd.toFixed(2)}`],
        ['중단', meta.stopped ?? '없음'],
      ],
    ),
    '',
    '## 판정 결과',
    '',
    markdownTable(
      ['구분', '필드', '판정 정답률', '정답 회차 채택 (회수)', '틀린 값 채택', '두 회차 오답 차단', '회수 실패', '형식 위반'],
      [groupRow('전체', summary), ...summary.byLevel.map(({ level, summary: s }) => groupRow(`L${level}`, s))],
    ),
    '',
    '- 판정 정답률: 판정 값이 정답 라벨과 같은 비율 (후보와 무관).',
    '- 회수: 한 회차가 정답인 필드 중 판정이 정답 회차 값을 골라 채택한 비율. 채택 필드는 신뢰도 0.9로 자동 승인까지 갈 수 있음.',
    '- 틀린 값 채택: 판정이 오답 회차 값과 같아 그 값을 채택한 건수. 자동 승인 오류로 이어질 수 있는 유일한 경로.',
    '- 두 회차 오답 차단: 두 회차가 모두 틀린 필드 중 불채택이나 형식 위반으로 신뢰도 0이 되어 검수로 간 비율.',
    '',
    '## 비용과 지연',
    '',
    markdownTable(
      ['항목', '값'],
      [
        ['실비 합계', `$${summary.costUsd.toFixed(6)}`],
        ['필드당 평균 실비', trials.length === 0 ? '-' : `$${(summary.costUsd / trials.length).toFixed(6)}`],
        ['필드당 지연 평균, p95, 최대 (ms)', `${summary.latencyMs.mean}, ${summary.latencyMs.p95}, ${summary.latencyMs.max}`],
        ['필드당 출력 토큰 평균, p95, 최대', `${summary.outputTokens.mean}, ${summary.outputTokens.p95}, ${summary.outputTokens.max}`],
      ],
    ),
    '',
    '## 필드별',
    '',
    markdownTable(
      ['세트', '단계', '필드', '정답', '1회차', '2회차', '판정', '결과'],
      trials.map((t) => [
        t.setId,
        `L${t.level}`,
        `${t.documentType}.${t.field}`,
        show(t.expected),
        `${show(t.run1)}${t.run1Correct ? ' (정답)' : ''}`,
        `${show(t.run2)}${t.run2Correct ? ' (정답)' : ''}`,
        t.ok ? show(t.value) : '-',
        OUTCOME_LABEL[t.outcome],
      ]),
    ),
    '',
  ];
  return lines.join('\n');
}

