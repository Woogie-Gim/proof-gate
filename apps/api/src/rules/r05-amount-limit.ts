import { type ClaimRuleInput, evidenceOf, notApplicable, pickDocument, type RuleCheck, type RuleConfig, targetsOf } from './rule-types';

// R-05 청구서 청구 금액이 자동 승인 한도 이하, 같은 금액은 통과
export function checkAmountLimit(input: ClaimRuleInput, config: RuleConfig): RuleCheck {
  const targets = targetsOf(input.documents, ['CLAIM_FORM']);
  const claim = pickDocument(input.documents, 'CLAIM_FORM');
  const claimAmount = claim?.fields.claimAmount ?? null;
  const detail = { claimAmount, limit: config.autoApproveLimit };

  if (claim === undefined || claimAmount === null) {
    return notApplicable('R-05', targets, detail);
  }
  const passed = claimAmount <= config.autoApproveLimit;
  return {
    ruleId: 'R-05',
    applicable: true,
    passed,
    code: passed ? null : 'OVER_LIMIT',
    evidence: [evidenceOf(claim, 'claimAmount', claimAmount)],
    targets,
    detail,
  };
}
