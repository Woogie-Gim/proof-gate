import { checkTotalMatch } from './r01-total-match';
import { checkRequiredDocuments } from './r02-required-documents';
import { checkDuplicateClaim } from './r03-duplicate-claim';
import { checkDateDeadline } from './r04-date-deadline';
import { checkAmountLimit } from './r05-amount-limit';
import { checkClaimantMatch } from './r06-claimant-match';
import { checkHospitalMatch } from './r07-hospital-match';
import { checkTreatmentDateMatch } from './r08-treatment-date-match';
import { checkAccountHolderMatch } from './r09-account-holder-match';
import type { ClaimRuleInput, RuleCheck, RuleConfig, RuleFn, RuleId } from './rule-types';

// claim 단위 규칙 판정, DB 없는 순수 함수 (SPEC 4.1)

const RULES: readonly RuleFn[] = [
  checkTotalMatch,
  checkRequiredDocuments,
  checkDuplicateClaim,
  checkDateDeadline,
  checkAmountLimit,
  checkClaimantMatch,
  checkHospitalMatch,
  checkTreatmentDateMatch,
  checkAccountHolderMatch,
];

export function evaluateClaim(input: ClaimRuleInput, config: RuleConfig): RuleCheck[] {
  return RULES.map((rule) => rule(input, config));
}

// 이 문서가 기록 대상인 규칙 결과
export function checksForDocument(checks: readonly RuleCheck[], documentId: string): RuleCheck[] {
  return checks.filter((check) => check.targets.includes(documentId));
}

// 판정 가능하고 통과하지 못한 규칙 ID
export function violationsOf(checks: readonly RuleCheck[]): RuleId[] {
  return checks.filter((check) => check.applicable && !check.passed).map((check) => check.ruleId);
}
