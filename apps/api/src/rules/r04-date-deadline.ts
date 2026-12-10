import { addYears, isAfter } from './rule-dates';
import { type ClaimRuleInput, type Evidence, evidenceOf, notApplicable, pickDocument, type RuleCheck, type RuleConfig, targetsOf } from './rule-types';

// R-04 진료일 <= 청구일 이고 청구일 <= 진료일 + 청구 기한, 세부내역서와 영수증 진료일을 각각 판정
export function checkDateDeadline(input: ClaimRuleInput, config: RuleConfig): RuleCheck {
  const targets = targetsOf(input.documents, ['CLAIM_FORM', 'ITEMIZED_BILL', 'RECEIPT']);
  const claim = pickDocument(input.documents, 'CLAIM_FORM');
  const claimDate = claim?.fields.claimDate ?? null;
  const sources = [pickDocument(input.documents, 'ITEMIZED_BILL'), pickDocument(input.documents, 'RECEIPT')]
    .flatMap((picked) => (picked !== undefined && picked.fields.treatmentDate !== null ? [{ picked, date: picked.fields.treatmentDate }] : []));
  const deadlineYears = config.claimDeadlineYears;

  if (claim === undefined || claimDate === null || sources.length === 0) {
    return notApplicable('R-04', targets, { claimDate, deadlineYears });
  }

  const codes: string[] = [];
  const violating: Evidence[] = [];
  for (const { picked, date } of sources) {
    const code = isAfter(date, claimDate)
      ? 'TREATMENT_AFTER_CLAIM'
      : isAfter(claimDate, addYears(date, deadlineYears)) ? 'DEADLINE_EXCEEDED' : null;
    if (code !== null) {
      codes.push(code);
      violating.push(evidenceOf(picked, 'treatmentDate', date));
    }
  }
  const passed = codes.length === 0;
  const compared = passed ? sources.map(({ picked, date }) => evidenceOf(picked, 'treatmentDate', date)) : violating;
  return {
    ruleId: 'R-04',
    applicable: true,
    passed,
    code: codes.includes('TREATMENT_AFTER_CLAIM') ? 'TREATMENT_AFTER_CLAIM' : codes[0] ?? null,
    evidence: [evidenceOf(claim, 'claimDate', claimDate), ...compared],
    targets,
    detail: { claimDate, deadlineYears, codes: [...new Set(codes)] },
  };
}
