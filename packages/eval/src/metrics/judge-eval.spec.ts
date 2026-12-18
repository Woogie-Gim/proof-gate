import { describe, expect, it } from 'vitest';
import type { MismatchField } from './analysis.js';
import { type JudgeTrial, prioritizeMismatches, renderJudgeMarkdown, summarizeJudge } from './judge-eval.js';

const base: MismatchField = {
  setId: 'set-0001',
  level: 1,
  docId: 'set-0001-RECEIPT',
  documentType: 'RECEIPT',
  field: 'hospital',
  expected: '온울내과의원',
  run1: '온울내과의원',
  run2: '은울내과의원',
  run1Correct: true,
  run2Correct: false,
};

function trial(overrides: Partial<JudgeTrial>): JudgeTrial {
  return { ...base, ok: true, value: '온울내과의원', attempts: 1, outcome: 'ADOPTED_RUN1', costUsd: 0.01, latencyMs: 3000, outputTokens: 200, ...overrides };
}

describe('prioritizeMismatches', () => {
  it('L3 먼저, 같은 단계는 계좌번호, 이름, 기관명, 항목 순', () => {
    const list: MismatchField[] = [
      { ...base, level: 1, field: 'maskedAccountNumber' },
      { ...base, level: 3, field: 'items' },
      { ...base, level: 3, field: 'hospital' },
      { ...base, level: 3, field: 'patientName' },
      { ...base, level: 2, field: 'total' },
    ];
    expect(prioritizeMismatches(list).map((m) => `L${m.level} ${m.field}`)).toEqual(['L3 patientName', 'L3 hospital', 'L3 items', 'L2 total', 'L1 maskedAccountNumber']);
  });
});

describe('summarizeJudge', () => {
  it('회수, 틀린 값 채택, 두 회차 오답 차단을 나눠 센다', () => {
    const trials = [
      trial({}),
      trial({ run1: '은울내과의원', run2: '온울내과의원', run1Correct: false, run2Correct: true, value: '은울내과의원', outcome: 'ADOPTED_RUN1' }),
      trial({ run1: '은울', run2: '은올', run1Correct: false, run2Correct: false, value: '온울내과의원', outcome: 'REJECTED', level: 3 }),
      trial({ ok: false, value: null, attempts: 2, outcome: 'FAILED', level: 3 }),
    ];
    const summary = summarizeJudge(trials);
    expect(summary.judgeCorrect.display).toBe('50.0% (2/4)');
    expect(summary.recovered.display).toBe('33.3% (1/3)');
    expect(summary.adoptedWrong).toBe(1);
    expect(summary.blockedBothWrong.display).toBe('100.0% (1/1)');
    expect(summary.missedRecoverable).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.costUsd).toBe(0.04);
    expect(summary.byLevel.map((l) => [l.level, l.summary.trials])).toEqual([[1, 2], [3, 2]]);
  });

  it('마크다운에 판정 결과와 필드별 표를 쓴다', () => {
    const trials = [trial({})];
    const markdown = renderJudgeMarkdown(
      { model: 'claude-opus-5-5', promptVersion: 'judge-v1', generatedAt: 'x', gitCommit: null, source: 'r.json', candidates: 43, limitUsd: 0.5, stopped: null },
      summarizeJudge(trials),
      trials,
    );
    expect(markdown).toContain('| 전체 | 1 | 100.0% (1/1) | 100.0% (1/1) | 0 |');
    expect(markdown).toContain('1회차 채택');
  });
});
