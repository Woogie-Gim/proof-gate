import type { BillItem, DocumentType } from '@proofgate/schema';
import type { GeneratorConfig } from './config.js';
import { addDays, addYears } from './dates.js';
import {
  BILL_ITEMS,
  amount,
  billItems,
  differentFrom,
  hospitalName,
  maskedAccountNumber,
  personName,
} from './fake-data.js';
import type { LabeledDocument, RuleId } from './label-schema.js';
import type { Rng } from './random.js';

// SPEC 6.2 청구 세트 시나리오, 정상 케이스에 위반 하나만 주입하는 단일 결함 방식

const MAX_ITEMS = 5;
const CLAIM_WINDOW_DAYS = 90;
const TREATMENT_TO_CLAIM_MAX_DAYS = 60;
const R01_MAX_DELTA = 50_000;
const R04_MIN_OVERDUE_DAYS = 30;
const R08_MAX_SHIFT_DAYS = 30;

// 정상 세트 합계 상한, R-01 차액을 더해도 자동 승인 한도 이하여야 단일 결함 유지
export const MAX_NORMAL_TOTAL = [...BILL_ITEMS]
  .sort((a, b) => b.max - a.max)
  .slice(0, MAX_ITEMS)
  .reduce((sum, item) => sum + item.max, 0);
export const MIN_AUTO_APPROVE_LIMIT = MAX_NORMAL_TOTAL + R01_MAX_DELTA;

const DOCUMENT_ORDER = ['CLAIM_FORM', 'ITEMIZED_BILL', 'RECEIPT', 'BANK_COPY'] as const satisfies readonly DocumentType[];

// 한 청구 세트의 사실과 서류별 표기 값
export interface ClaimCase {
  claimant: string;
  hospital: string;
  treatmentDate: string;
  claimDate: string;
  items: BillItem[];
  maskedAccountNumber: string;
  claimAmount: number;
  paidAmount: number;
  receiptPatientName: string;
  receiptHospital: string;
  receiptTreatmentDate: string;
  bankAccountHolder: string;
  missing: DocumentType | null;
}

export interface Injected {
  claimCase: ClaimCase;
  variant: string | null;
}

export type InjectableRule = Exclude<RuleId, 'R-03'>;

export function sumItems(items: readonly BillItem[]): number {
  return items.reduce((sum, item) => sum + (item.amount ?? 0), 0);
}

// 중복 청구(R-03) 판정에 쓰는 핵심 필드 조합 키
export function duplicateKey(claimCase: ClaimCase): string {
  return [claimCase.claimant, claimCase.treatmentDate, claimCase.claimAmount, claimCase.hospital].join('|');
}

// 모든 규칙을 통과하는 케이스, 진료일 이후 0~60일 안에 청구
export function normalCase(rng: Rng, config: GeneratorConfig): ClaimCase {
  const claimDate = addDays(config.referenceDate, -rng.int(0, CLAIM_WINDOW_DAYS));
  const treatmentDate = addDays(claimDate, -rng.int(0, TREATMENT_TO_CLAIM_MAX_DAYS));
  const items = billItems(rng, MAX_ITEMS);
  const total = sumItems(items);
  const claimant = personName(rng);
  const hospital = hospitalName(rng);
  return {
    claimant,
    hospital,
    treatmentDate,
    claimDate,
    items,
    maskedAccountNumber: maskedAccountNumber(rng),
    claimAmount: total,
    paidAmount: total,
    receiptPatientName: claimant,
    receiptHospital: hospital,
    receiptTreatmentDate: treatmentDate,
    bankAccountHolder: claimant,
    missing: null,
  };
}

// 정상 케이스에 규칙 하나의 위반만 주입
export function inject(rule: InjectableRule, base: ClaimCase, rng: Rng, config: GeneratorConfig): Injected {
  const total = sumItems(base.items);

  switch (rule) {
    case 'R-01': {
      const delta = amount(rng, 1_000, R01_MAX_DELTA);
      if (rng.chance(0.5) && total > delta) {
        return { claimCase: { ...base, claimAmount: total - delta }, variant: 'CLAIM_UNDER_BILL' };
      }
      return { claimCase: { ...base, claimAmount: total + delta }, variant: 'CLAIM_OVER_BILL' };
    }
    case 'R-02': {
      const missing = rng.pick(['ITEMIZED_BILL', 'RECEIPT'] as const);
      return { claimCase: { ...base, missing }, variant: `MISSING_${missing}` };
    }
    case 'R-04': {
      if (rng.chance(0.5)) {
        const treatmentDate = addDays(base.claimDate, rng.int(1, 30));
        return { claimCase: { ...base, treatmentDate, receiptTreatmentDate: treatmentDate }, variant: 'TREATMENT_AFTER_CLAIM' };
      }
      const deadlineStart = addYears(base.claimDate, -config.claimDeadlineYears);
      const treatmentDate = addDays(deadlineStart, -rng.int(R04_MIN_OVERDUE_DAYS, 365));
      return { claimCase: { ...base, treatmentDate, receiptTreatmentDate: treatmentDate }, variant: 'DEADLINE_EXCEEDED' };
    }
    case 'R-05': {
      // 항목 금액을 같은 배수로 키워 합계, 청구 금액, 납부 금액 일치를 유지한 채 한도 초과
      const factor = Math.floor(config.autoApproveLimit / total) + rng.int(1, 3);
      const items = base.items.map((item) => ({ ...item, amount: (item.amount ?? 0) * factor }));
      const scaled = sumItems(items);
      return { claimCase: { ...base, items, claimAmount: scaled, paidAmount: scaled }, variant: null };
    }
    case 'R-06':
      return {
        claimCase: { ...base, receiptPatientName: differentFrom(rng, base.claimant, personName) },
        variant: null,
      };
    case 'R-07':
      return {
        claimCase: { ...base, receiptHospital: differentFrom(rng, base.hospital, hospitalName) },
        variant: null,
      };
    case 'R-08':
      // 영수증 진료일만 앞당김, 청구일 이전이라 R-04 유지, R-03 키는 세부내역서 진료일이라 불변
      return {
        claimCase: { ...base, receiptTreatmentDate: addDays(base.treatmentDate, -rng.int(1, R08_MAX_SHIFT_DAYS)) },
        variant: null,
      };
    case 'R-09':
      return {
        claimCase: { ...base, bankAccountHolder: differentFrom(rng, base.claimant, personName) },
        variant: null,
      };
  }
}

// 2차 배치 다양성 변형 (SPEC 6.2 표), 경계 케이스는 4.1 경계 규칙상 통과 또는 위반이 확정되는 값만 사용
const BOUNDARY_MAX_DAYS = 7;
const NEAR_LIMIT_RATIO = 0.9;
const JUST_OVER_LIMIT_RATIO = 1.01;
const NORMAL_VARIANT_CYCLE = 20;

export const NORMAL_VARIANTS = ['NEAR_LIMIT', 'AT_LIMIT', 'NEAR_DEADLINE', 'NO_BANK_COPY', 'SMALL_AMOUNT'] as const;
export type NormalVariant = (typeof NORMAL_VARIANTS)[number];

// 2차 배치 정상 세트 순번별 변형, 주기 20 중 앞 5칸만 변형
export function normalVariantFor(ordinal: number): NormalVariant | null {
  return ordinal % NORMAL_VARIANT_CYCLE < NORMAL_VARIANTS.length
    ? (NORMAL_VARIANTS[ordinal % NORMAL_VARIANT_CYCLE] as NormalVariant)
    : null;
}

// 항목 금액을 같은 배수로 키우고 차액을 마지막 항목에 더해 합계, 청구 금액, 납부 금액을 target으로 맞춤
function withTotal(base: ClaimCase, target: number): ClaimCase {
  const factor = Math.max(1, Math.floor(target / sumItems(base.items)));
  const items = base.items.map((item) => ({ ...item, amount: (item.amount ?? 0) * factor }));
  const last = items[items.length - 1];
  if (last === undefined) {
    throw new Error('항목 없는 케이스는 합계 조정 불가');
  }
  last.amount = (last.amount ?? 0) + target - sumItems(items);
  if (items.some((item) => (item.amount ?? 0) <= 0)) {
    throw new Error(`합계 ${target}원으로 조정 불가`);
  }
  return { ...base, items, claimAmount: target, paidAmount: target };
}

// 청구일 기준 기한 시작일(청구일 - N년)에서 days만큼 이동한 진료일
function treatmentFromDeadline(base: ClaimCase, config: GeneratorConfig, days: number): ClaimCase {
  const treatmentDate = addDays(addYears(base.claimDate, -config.claimDeadlineYears), days);
  return { ...base, treatmentDate, receiptTreatmentDate: treatmentDate };
}

// 위반 없는 정상 변형, NEAR_DEADLINE 0일은 기한 만료 당일이라 통과
export function diverseNormal(variant: NormalVariant, rng: Rng, config: GeneratorConfig): ClaimCase {
  const base = normalCase(rng, config);
  const limit = config.autoApproveLimit;
  switch (variant) {
    case 'NEAR_LIMIT':
      return withTotal(base, amount(rng, limit * NEAR_LIMIT_RATIO, limit - 10));
    case 'AT_LIMIT':
      return withTotal(base, limit);
    case 'NEAR_DEADLINE':
      return treatmentFromDeadline(base, config, rng.int(0, BOUNDARY_MAX_DAYS));
    case 'NO_BANK_COPY':
      return { ...base, missing: 'BANK_COPY' };
    case 'SMALL_AMOUNT': {
      const items = billItems(rng, 1);
      const total = sumItems(items);
      return { ...base, items, claimAmount: total, paidAmount: total };
    }
  }
}

// 2차 배치 위반 주입, 순번에 따라 경계 변형을 넣고 나머지는 1차와 같은 주입
export function injectExpansion(rule: InjectableRule, base: ClaimCase, rng: Rng, config: GeneratorConfig, ordinal: number): Injected {
  if (rule === 'R-02' && ordinal % 3 === 0) {
    return { claimCase: { ...base, missing: 'CLAIM_FORM' }, variant: 'MISSING_CLAIM_FORM' };
  }
  if (rule === 'R-04' && ordinal % 3 === 0) {
    return { claimCase: treatmentFromDeadline(base, config, -rng.int(1, BOUNDARY_MAX_DAYS)), variant: 'DEADLINE_JUST_EXCEEDED' };
  }
  if (rule === 'R-05' && ordinal % 2 === 0) {
    const limit = config.autoApproveLimit;
    return { claimCase: withTotal(base, amount(rng, limit + 10, limit * JUST_OVER_LIMIT_RATIO)), variant: 'JUST_OVER_LIMIT' };
  }
  return inject(rule, base, rng, config);
}

// 케이스를 서류 4종 필드로 펼침, 누락 서류는 제외
export function toDocuments(setId: string, claimCase: ClaimCase): LabeledDocument[] {
  const total = sumItems(claimCase.items);
  const fieldsByType = {
    CLAIM_FORM: {
      type: 'CLAIM_FORM',
      claimant: claimCase.claimant,
      claimDate: claimCase.claimDate,
      claimAmount: claimCase.claimAmount,
      accountHolder: claimCase.claimant,
    },
    ITEMIZED_BILL: {
      type: 'ITEMIZED_BILL',
      hospital: claimCase.hospital,
      treatmentDate: claimCase.treatmentDate,
      items: claimCase.items.map((item) => ({ ...item })),
      total,
    },
    RECEIPT: {
      type: 'RECEIPT',
      hospital: claimCase.receiptHospital,
      treatmentDate: claimCase.receiptTreatmentDate,
      patientName: claimCase.receiptPatientName,
      paidAmount: claimCase.paidAmount,
    },
    BANK_COPY: {
      type: 'BANK_COPY',
      accountHolder: claimCase.bankAccountHolder,
      maskedAccountNumber: claimCase.maskedAccountNumber,
    },
  } as const satisfies { [K in DocumentType]: LabeledDocument['fields'] & { type: K } };

  return DOCUMENT_ORDER.filter((type) => type !== claimCase.missing).map((type) => ({
    docId: `${setId}-${type}`,
    fields: fieldsByType[type],
  }));
}
