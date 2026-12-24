import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RuleCheck, RuleId } from '../rules/rule-types';

// 검수자가 사유를 적고 확인 처리할 수 있는 규칙, R-02는 반려 후 재제출로만 해소 (SPEC 7.11)
export const ACKNOWLEDGEABLE_RULES = ['R-01', 'R-03', 'R-04', 'R-06', 'R-07', 'R-08', 'R-09'] as const satisfies readonly RuleId[];

export const violationKeySchema = z.string().regex(/^[0-9a-f]{64}$/);

const acknowledgementSchema = z.object({
  ruleId: z.enum(ACKNOWLEDGEABLE_RULES),
  violationKey: violationKeySchema,
  note: z.string(),
  acknowledgedBy: z.string(),
  acknowledgedAt: z.string(),
});
export type Acknowledgement = z.infer<typeof acknowledgementSchema>;
export const acknowledgementsSchema = z.array(acknowledgementSchema);

// 위반 내용의 해시, 근거 값이나 상대 청구가 바뀌면 달라짐
export function violationKeyOf(check: RuleCheck): string {
  return createHash('sha256').update(JSON.stringify([check.ruleId, check.code, check.evidence, check.detail])).digest('hex');
}

// 지금 위반 내용과 일치하는 확인 처리의 규칙 ID
export function acknowledgedRulesOf(checks: readonly RuleCheck[], acknowledgements: readonly Acknowledgement[]): string[] {
  return checks
    .filter((check) => !check.passed && acknowledgements.some((item) => item.ruleId === check.ruleId && item.violationKey === violationKeyOf(check)))
    .map((check) => check.ruleId);
}
