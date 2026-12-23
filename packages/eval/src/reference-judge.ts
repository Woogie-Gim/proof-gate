import type { ExtractedDocument } from '@proofgate/schema';
import { addYears, isAfter } from './dates.js';
import type { ClaimSetLabel, RuleId } from './label-schema.js';

// 생성기, API 규칙 엔진과 독립적으로 SPEC 4절 규칙을 다시 구현한 참조 판정기
// 정답 라벨 세트를 입력으로 기대 위반을 계산, 판정에 필요한 서류가 없으면 판정 불가

export interface ReferenceRuleConfig {
  claimDeadlineYears: number;
  autoApproveLimit: number;
}

type FieldsOf<T extends ExtractedDocument['type']> = Extract<ExtractedDocument, { type: T }>;

function find<T extends ExtractedDocument['type']>(set: ClaimSetLabel, type: T): FieldsOf<T> | undefined {
  for (const doc of set.documents) {
    const fields: ExtractedDocument = doc.fields;
    if (fields.type === type) return fields as FieldsOf<T>;
  }
  return undefined;
}

const squash = (value: string | null | undefined) => value?.replace(/\s+/g, '') ?? null;

// 청구인|진료일|청구 금액|의료기관, 진료일과 의료기관은 세부내역서 우선
function duplicateKeyOf(set: ClaimSetLabel): string | null {
  const claim = find(set, 'CLAIM_FORM');
  const place = find(set, 'ITEMIZED_BILL') ?? find(set, 'RECEIPT');
  if (!claim?.claimant || claim.claimAmount === null || !place?.treatmentDate || !place.hospital) return null;
  return [squash(claim.claimant), place.treatmentDate, claim.claimAmount, squash(place.hospital)].join('|');
}

export function referenceViolations(set: ClaimSetLabel, earlier: readonly ClaimSetLabel[], config: ReferenceRuleConfig): RuleId[] {
  const claim = find(set, 'CLAIM_FORM');
  const bill = find(set, 'ITEMIZED_BILL');
  const receipt = find(set, 'RECEIPT');
  const bank = find(set, 'BANK_COPY');
  const violations: RuleId[] = [];

  if (claim?.claimAmount != null && bill?.items) {
    // 금액을 읽지 못한 항목이 있으면 합계를 알 수 없어 판정 불가
    let sum: number | null = 0;
    for (const item of bill.items) sum = sum === null || item.amount === null ? null : sum + item.amount;
    if (sum !== null && sum !== claim.claimAmount) violations.push('R-01');
  }

  const types = set.documents.map((doc) => doc.fields.type);
  const required = ['CLAIM_FORM', 'ITEMIZED_BILL', 'RECEIPT'] as const;
  if (required.some((type) => !types.includes(type)) || new Set(types).size !== types.length) violations.push('R-02');

  const own = duplicateKeyOf(set);
  if (own !== null && earlier.some((s) => duplicateKeyOf(s) === own)) violations.push('R-03');

  if (claim?.claimDate) {
    const treatmentDates = [bill?.treatmentDate, receipt?.treatmentDate].filter((date): date is string => Boolean(date));
    const bad = treatmentDates.some((date) =>
      isAfter(date, claim.claimDate as string) || isAfter(claim.claimDate as string, addYears(date, config.claimDeadlineYears)));
    if (bad) violations.push('R-04');
  }
  if (claim?.claimAmount != null && claim.claimAmount > config.autoApproveLimit) violations.push('R-05');
  if (claim?.claimant && receipt?.patientName && squash(claim.claimant) !== squash(receipt.patientName)) violations.push('R-06');
  if (bill?.hospital && receipt?.hospital && squash(bill.hospital) !== squash(receipt.hospital)) violations.push('R-07');
  // 같은 진료의 두 서류는 진료일이 같아야 함, 날짜 형식은 스키마가 보장
  if (bill?.treatmentDate && receipt?.treatmentDate && bill.treatmentDate !== receipt.treatmentDate) violations.push('R-08');
  // 청구서에 적은 예금주와 첨부 통장 예금주, 통장 사본이 없으면 비교하지 않음
  if (claim?.accountHolder && bank?.accountHolder && squash(claim.accountHolder) !== squash(bank.accountHolder)) violations.push('R-09');

  return violations;
}
