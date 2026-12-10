import { normalizeName } from './normalize';
import { type ClaimRuleInput, type Evidence, evidenceOf, pickDocument, type RuleCheck, type RuleDocument, targetsOf } from './rule-types';

// claim 핵심 키 청구인|진료일|청구 금액|의료기관, 진료일과 의료기관은 세부내역서 우선이고 없으면 영수증
export function claimKey(docs: readonly RuleDocument[]): { key: string; evidence: Evidence[] } | null {
  const claim = pickDocument(docs, 'CLAIM_FORM');
  const place = pickDocument(docs, 'ITEMIZED_BILL') ?? pickDocument(docs, 'RECEIPT');
  if (claim === undefined || place === undefined) return null;
  const { claimant, claimAmount } = claim.fields;
  const { treatmentDate, hospital } = place.fields;
  if (claimant === null || claimAmount === null || treatmentDate === null || hospital === null) return null;
  return {
    key: [normalizeName(claimant), treatmentDate, claimAmount, normalizeName(hospital)].join('|'),
    evidence: [
      evidenceOf(claim, 'claimant', claimant),
      evidenceOf(place, 'treatmentDate', treatmentDate),
      evidenceOf(claim, 'claimAmount', claimAmount),
      evidenceOf(place, 'hospital', hospital),
    ],
  };
}

function withClaim(evidence: Evidence[], claimId: string): Evidence[] {
  return evidence.map((item) => ({ ...item, claimId }));
}

// R-03 앞선 다른 claim과 같은 파일(SAME_FILE)이거나 핵심 필드 키가 같음(SAME_FIELDS), 통장 사본은 파일 비교 제외
export function checkDuplicateClaim(input: ClaimRuleInput): RuleCheck {
  const evidence: Evidence[] = [];

  const fileMatches = input.documents
    .filter((doc) => doc.type !== 'BANK_COPY')
    .flatMap((doc) => input.priorDocuments.filter((prior) => prior.fileHash === doc.fileHash).map((prior) => ({ doc, prior })));
  for (const { doc, prior } of fileMatches) {
    evidence.push(
      { documentId: doc.documentId, type: doc.type, field: 'fileHash', value: doc.fileHash },
      { documentId: prior.documentId, claimId: prior.claimId, type: prior.type, field: 'fileHash', value: prior.fileHash },
    );
  }

  const own = claimKey(input.documents);
  const matchedClaims: string[] = [];
  if (own !== null) {
    const priorClaimIds = [...new Set(input.priorDocuments.map((prior) => prior.claimId))];
    for (const claimId of priorClaimIds) {
      const prior = claimKey(input.priorDocuments.filter((doc) => doc.claimId === claimId));
      if (prior?.key === own.key) {
        matchedClaims.push(claimId);
        evidence.push(...withClaim(prior.evidence, claimId));
      }
    }
    if (matchedClaims.length > 0) evidence.unshift(...own.evidence);
  }

  const sameFile = fileMatches.length > 0;
  const sameFields = own === null ? null : matchedClaims.length > 0;
  const duplicateOf = [...new Set([...fileMatches.map(({ prior }) => prior.claimId), ...matchedClaims])];
  return {
    ruleId: 'R-03',
    applicable: true,
    passed: !sameFile && sameFields !== true,
    code: sameFile ? 'SAME_FILE' : sameFields === true ? 'SAME_FIELDS' : null,
    evidence,
    targets: targetsOf(input.documents),
    detail: { sameFile, sameFields, duplicateOf },
  };
}
