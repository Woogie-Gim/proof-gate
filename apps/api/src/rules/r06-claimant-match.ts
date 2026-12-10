import { sameName } from './normalize';
import { type ClaimRuleInput, evidenceOf, notApplicable, pickDocument, type RuleCheck, targetsOf } from './rule-types';

// R-06 청구서 청구인과 영수증 환자명 일치, 공백 차이는 무시
export function checkClaimantMatch(input: ClaimRuleInput): RuleCheck {
  const targets = targetsOf(input.documents, ['CLAIM_FORM', 'RECEIPT']);
  const claim = pickDocument(input.documents, 'CLAIM_FORM');
  const receipt = pickDocument(input.documents, 'RECEIPT');
  const claimant = claim?.fields.claimant ?? null;
  const patientName = receipt?.fields.patientName ?? null;
  const detail = { claimant, patientName };

  if (claim === undefined || receipt === undefined || claimant === null || patientName === null) {
    return notApplicable('R-06', targets, detail);
  }
  const passed = sameName(claimant, patientName);
  return {
    ruleId: 'R-06',
    applicable: true,
    passed,
    code: passed ? null : 'CLAIMANT_MISMATCH',
    evidence: [evidenceOf(claim, 'claimant', claimant), evidenceOf(receipt, 'patientName', patientName)],
    targets,
    detail,
  };
}
