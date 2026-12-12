import { sameName } from './normalize';
import { type ClaimRuleInput, evidenceOf, notApplicable, pickDocument, type RuleCheck, targetsOf } from './rule-types';

// R-09 청구서 예금주와 통장 사본 예금주 일치, 공백 차이는 무시. 통장 사본은 필수가 아니라 없으면 판정 불가
export function checkAccountHolderMatch(input: ClaimRuleInput): RuleCheck {
  const targets = targetsOf(input.documents, ['CLAIM_FORM', 'BANK_COPY']);
  const claim = pickDocument(input.documents, 'CLAIM_FORM');
  const bank = pickDocument(input.documents, 'BANK_COPY');
  const claimHolder = claim?.fields.accountHolder ?? null;
  const bankHolder = bank?.fields.accountHolder ?? null;
  const detail = { claimHolder, bankHolder };

  if (claim === undefined || bank === undefined || claimHolder === null || bankHolder === null) {
    return notApplicable('R-09', targets, detail);
  }
  const passed = sameName(claimHolder, bankHolder);
  return {
    ruleId: 'R-09',
    applicable: true,
    passed,
    code: passed ? null : 'ACCOUNT_HOLDER_MISMATCH',
    evidence: [evidenceOf(claim, 'accountHolder', claimHolder), evidenceOf(bank, 'accountHolder', bankHolder)],
    targets,
    detail,
  };
}
