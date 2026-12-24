import { z } from 'zod';

// validations 행을 통과, 위반, 판정 불가로 구분 (SPEC 4.1, 7.11)

export type RuleOutcome = 'PASSED' | 'VIOLATED' | 'NOT_APPLICABLE';

export interface RuleResultView {
  ruleId: string;
  outcome: RuleOutcome;
  code: string | null;
  detail: Record<string, unknown>;
}

const detailSchema = z.record(z.string(), z.unknown()).catch({});

// 판정 불가도 passed=true로 저장되므로 applicable이 true일 때만 통과
export function ruleOutcomeOf(passed: boolean, applicable: unknown): RuleOutcome {
  if (applicable === false) return 'NOT_APPLICABLE';
  if (!passed) return 'VIOLATED';
  return applicable === true ? 'PASSED' : 'NOT_APPLICABLE';
}

export function toRuleResult(row: { ruleId: string; passed: boolean; detail: unknown }): RuleResultView {
  const { applicable, code, ...detail } = detailSchema.parse(row.detail);
  return { ruleId: row.ruleId, outcome: ruleOutcomeOf(row.passed, applicable), code: typeof code === 'string' ? code : null, detail };
}
