import type { ClaimForm, ItemizedBill, Receipt } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import type { ClaimSetLabel, RuleId, Scenario } from '../label-schema.js';
import { computeMetrics, misreadFieldDistribution } from './compute.js';
import { misreadWeight } from './core-fields.js';
import { compareFields, sameValue } from './field-compare.js';
import { NOT_APPLICABLE, ratio } from './ratio.js';
import { HOLDOUT_WARNING, buildReport, renderMarkdown, reportTitle, type ReportMeta } from './report.js';
import type { EvalCase, EvalDocument, Route } from './types.js';

// 청구서 4필드 + 영수증 4필드, claim당 8필드인 손계산용 입력

const claimForm: ClaimForm = { type: 'CLAIM_FORM', claimant: '김하늘', claimDate: '2026-11-20', claimAmount: 48000, accountHolder: '김하늘' };
const receipt: Receipt = { type: 'RECEIPT', hospital: '가온의원', treatmentDate: '2026-11-15', patientName: '김하늘', paidAmount: 48000 };

function label(setId: string, scenario: Scenario): ClaimSetLabel {
  const violations: RuleId[] = scenario === 'NORMAL' ? [] : [scenario];
  return {
    setId,
    scenario,
    variant: null,
    documents: [
      { docId: `${setId}-CLAIM_FORM`, fields: claimForm },
      { docId: `${setId}-RECEIPT`, fields: receipt },
    ],
    expected: { violations, route: violations.length > 0 ? 'NEEDS_REVIEW' : 'AUTO_APPROVED', duplicateOf: null },
  };
}

function evalCase(
  setId: string,
  scenario: Scenario,
  route: Route,
  level: number,
  overrides: { claimForm?: Partial<EvalDocument>; receipt?: Partial<EvalDocument> } = {},
): EvalCase {
  return {
    setId,
    level,
    label: label(setId, scenario),
    route,
    documents: [
      { docId: `${setId}-CLAIM_FORM`, predictedType: 'CLAIM_FORM', fields: claimForm, reasons: [], injected: [], ...overrides.claimForm },
      { docId: `${setId}-RECEIPT`, predictedType: 'RECEIPT', fields: receipt, reasons: [], injected: [], ...overrides.receipt },
    ],
  };
}

const cases: EvalCase[] = [
  // A 정상, 자동 승인, 전 필드 일치
  evalCase('set-0001', 'NORMAL', 'AUTO_APPROVED', 1),
  // B 정상인데 검수 (오탐), 영수증 환자명 null
  evalCase('set-0002', 'NORMAL', 'NEEDS_REVIEW', 1, { receipt: { fields: { ...receipt, patientName: null }, reasons: ['NULL_FIELD'] } }),
  // C R-01 위반, 검수, 사유 R-01
  evalCase('set-0003', 'R-01', 'NEEDS_REVIEW', 1, { claimForm: { reasons: ['R-01'] } }),
  // D R-06 위반을 놓치고 자동 승인, 청구 금액도 오독 (둘 다 해당)
  evalCase('set-0004', 'R-06', 'AUTO_APPROVED', 1, { claimForm: { fields: { ...claimForm, claimAmount: 84000 }, injected: ['valueChange'] } }),
  // E 정상, 영수증을 청구서로 오분류한 채 자동 승인 (값 오독, 영수증 4필드 null)
  evalCase('set-0005', 'NORMAL', 'AUTO_APPROVED', 2, { receipt: { predictedType: 'CLAIM_FORM', fields: claimForm, injected: ['misclassify'] } }),
  // F R-05 위반, 검수지만 사유는 NULL_FIELD뿐 (분기 탐지 O, 사유 일치 X)
  evalCase('set-0006', 'R-05', 'NEEDS_REVIEW', 2, { receipt: { reasons: ['NULL_FIELD'] } }),
];

describe('ratio', () => {
  it('분모 0이면 rate null과 해당 없음', () => {
    expect(ratio(0, 0)).toEqual({ numerator: 0, denominator: 0, rate: null, display: NOT_APPLICABLE });
  });

  it('소수 첫째 자리 백분율과 분수 표시', () => {
    expect(ratio(1, 3).display).toBe('33.3% (1/3)');
    expect(ratio(3, 3).rate).toBe(1);
  });

  it('분자가 분모보다 크거나 음수, 소수면 오류', () => {
    expect(() => ratio(2, 1)).toThrow();
    expect(() => ratio(-1, 1)).toThrow();
    expect(() => ratio(0.5, 1)).toThrow();
  });
});

describe('compareFields', () => {
  it('문자열은 앞뒤 공백만 무시', () => {
    expect(sameValue('가온의원', ' 가온의원 ')).toBe(true);
    expect(sameValue('가온 의원', '가온의원')).toBe(false);
  });

  it('items 배열은 깊게 비교하고 항목 하나만 달라도 오답', () => {
    const items = [{ name: '진찰료', amount: 18000 }, { name: '검사료', amount: 30000 }];
    expect(sameValue(items, [{ name: '진찰료', amount: 18000 }, { name: '검사료', amount: 30000 }])).toBe(true);
    expect(sameValue(items, [{ name: '진찰료', amount: 18000 }, { name: '검사료', amount: 3000 }])).toBe(false);
  });

  it('유형이 다른 채택 값이면 전 필드 오답이자 null', () => {
    const matches = compareFields(receipt, claimForm);
    expect(matches).toHaveLength(4);
    expect(matches.every((m) => !m.ok && m.isNull && m.actual === null)).toBe(true);
  });

  it('채택 값이 없으면 전 필드 오답이자 null, null 응답도 오답', () => {
    expect(compareFields(claimForm, null).every((m) => !m.ok && m.isNull)).toBe(true);
    const partial = compareFields(claimForm, { ...claimForm, claimant: null });
    expect(partial.filter((m) => !m.ok).map((m) => m.field)).toEqual(['claimant']);
    expect(partial.filter((m) => m.isNull).map((m) => m.field)).toEqual(['claimant']);
  });
});

describe('computeMetrics 손계산 6건', () => {
  const metrics = computeMetrics(cases);
  const { claims, fields } = metrics.overall;

  it('자동 처리율 = 자동 승인 A, D, E / 전체 6', () => {
    expect(claims.claims).toBe(6);
    expect(claims.autoProcessing).toMatchObject({ numerator: 3, denominator: 6 });
  });

  it('정상 claim 기준 자동 처리율 = 정상 A, B, E 중 자동 승인 A, E (1 - 오탐률)', () => {
    expect(claims.autoProcessingNormal).toMatchObject({ numerator: 2, denominator: 3 });
  });

  it('오류 탐지율 = 위반 C, D, F 중 검수 C, F', () => {
    expect(claims.errorDetection).toMatchObject({ numerator: 2, denominator: 3 });
  });

  it('정상 세트 오탐률 = 정상 A, B, E 중 검수 B', () => {
    expect(claims.falsePositive).toMatchObject({ numerator: 1, denominator: 3 });
  });

  it('자동 승인 오류율 = 자동 승인 3건 중 D, E (D는 두 종류지만 1건)', () => {
    expect(claims.autoApproveError).toMatchObject({ numerator: 2, denominator: 3 });
    expect(claims.missedViolation).toMatchObject({ numerator: 1, denominator: 3 });
    expect(claims.coreMisread).toMatchObject({ numerator: 2, denominator: 3 });
    expect(claims.bothErrors).toMatchObject({ numerator: 1, denominator: 3 });
    // 비핵심 필드가 없는 입력이라 v1과 같고 비핵심 오독은 0
    expect(claims.autoApproveErrorV1).toMatchObject({ numerator: 2, denominator: 3 });
    expect(claims.nonCoreMisread).toMatchObject({ numerator: 0, denominator: 3 });
  });

  it('잘못된 자동 승인 목록에 종류, 틀린 필드, 주입 종류 기록', () => {
    expect(metrics.autoApproveErrors.map((e) => [e.setId, e.kinds])).toEqual([
      ['set-0004', ['MISSED_VIOLATION', 'CORE_MISREAD']],
      ['set-0005', ['CORE_MISREAD']],
    ]);
    const [d, e] = metrics.autoApproveErrors;
    expect(d?.misreads).toMatchObject([{ docId: 'set-0004-CLAIM_FORM', field: 'claimAmount', expected: 48000, actual: 84000, injected: ['valueChange'] }]);
    expect(e?.misreads.map((m) => m.field)).toEqual(['hospital', 'treatmentDate', 'patientName', 'paidAmount']);
  });

  it('필드 정확도 = 48필드 중 오답 B 1, D 1, E 4를 뺀 42, null은 B 1 + E 4', () => {
    expect(fields.accuracy).toMatchObject({ numerator: 42, denominator: 48 });
    expect(fields.nullRate).toMatchObject({ numerator: 5, denominator: 48 });
    expect(fields.classification).toMatchObject({ numerator: 11, denominator: 12 });
  });

  it('열화 단계별 집계', () => {
    const [l1, l2] = metrics.byLevel;
    expect(l1?.level).toBe(1);
    expect(l1?.claims.autoProcessing).toMatchObject({ numerator: 2, denominator: 4 });
    expect(l1?.claims.autoApproveError).toMatchObject({ numerator: 1, denominator: 2 });
    expect(l1?.fields.accuracy).toMatchObject({ numerator: 30, denominator: 32 });
    expect(l2?.claims.errorDetection).toMatchObject({ numerator: 1, denominator: 1 });
    expect(l2?.claims.falsePositive).toMatchObject({ numerator: 0, denominator: 1 });
    expect(l2?.fields.accuracy).toMatchObject({ numerator: 12, denominator: 16 });
  });

  it('문서 유형별 집계, 문서가 없는 유형은 해당 없음', () => {
    const byType = Object.fromEntries(metrics.byDocumentType.map((t) => [t.type, t]));
    expect(byType.CLAIM_FORM?.accuracy).toMatchObject({ numerator: 23, denominator: 24 });
    expect(byType.RECEIPT?.accuracy).toMatchObject({ numerator: 19, denominator: 24 });
    expect(byType.RECEIPT?.classification).toMatchObject({ numerator: 5, denominator: 6 });
    expect(byType.ITEMIZED_BILL?.accuracy.display).toBe(NOT_APPLICABLE);
  });

  it('규칙별 분기 탐지와 사유 일치는 따로 셈', () => {
    const byRule = Object.fromEntries(metrics.byRule.map((r) => [r.ruleId, r]));
    expect(byRule['R-01']).toMatchObject({ routed: { numerator: 1, denominator: 1 }, reasonMatched: { numerator: 1, denominator: 1 } });
    expect(byRule['R-05']).toMatchObject({ routed: { numerator: 1, denominator: 1 }, reasonMatched: { numerator: 0, denominator: 1 } });
    expect(byRule['R-06']).toMatchObject({ routed: { numerator: 0, denominator: 1 }, reasonMatched: { numerator: 0, denominator: 1 } });
    expect(byRule['R-02']?.routed.display).toBe(NOT_APPLICABLE);
  });

  it('처리 결과에 없는 라벨 문서는 분류와 필드 모두 오답', () => {
    const missing = evalCase('set-0007', 'NORMAL', 'NEEDS_REVIEW', 1);
    const result = computeMetrics([{ ...missing, documents: missing.documents.slice(0, 1) }]).overall.fields;
    expect(result.accuracy).toMatchObject({ numerator: 4, denominator: 8 });
    expect(result.nullRate).toMatchObject({ numerator: 4, denominator: 8 });
    expect(result.classification).toMatchObject({ numerator: 1, denominator: 2 });
  });
});

describe('분모 0 경계', () => {
  it('빈 입력은 모든 비율이 해당 없음', () => {
    const metrics = computeMetrics([]);
    const { claims, fields } = metrics.overall;
    for (const r of [claims.autoProcessing, claims.errorDetection, claims.falsePositive, claims.autoApproveError, fields.accuracy, fields.nullRate]) {
      expect(r.rate).toBeNull();
      expect(r.display).toBe(NOT_APPLICABLE);
    }
    expect(metrics.byLevel).toEqual([]);
    expect(metrics.autoApproveErrors).toEqual([]);
  });

  it('자동 승인이 0건이면 자동 승인 오류율은 0%가 아니라 해당 없음', () => {
    const claims = computeMetrics([cases[1], cases[2]].filter((c) => c !== undefined)).overall.claims;
    expect(claims.autoProcessing.display).toBe('0.0% (0/2)');
    expect(claims.autoApproveError.display).toBe(NOT_APPLICABLE);
    expect(claims.missedViolation.display).toBe(NOT_APPLICABLE);
  });

  it('정상 세트가 없으면 오탐률 해당 없음, 위반 세트가 없으면 탐지율 해당 없음', () => {
    expect(computeMetrics([cases[2]].filter((c) => c !== undefined)).overall.claims.falsePositive.display).toBe(NOT_APPLICABLE);
    expect(computeMetrics([cases[0]].filter((c) => c !== undefined)).overall.claims.errorDetection.display).toBe(NOT_APPLICABLE);
  });
});

describe('renderMarkdown', () => {
  const meta: ReportMeta = {
    title: '테스트 리포트',
    mode: 'mock',
    injection: { name: '주입 없음', seed: null, rates: {} },
    generatedAt: '2026-12-11T00:00:00.000Z',
    gitCommit: 'abc1234',
    dataset: { version: 'seed42-n1-00000000', split: 'dev', seed: 42, referenceDate: '2026-11-30', scenarioCounts: { NORMAL: 1 }, evaluatedSets: 1, claims: 1, documents: 2, levels: [1], auxiliarySets: [] },
    model: { id: 'mock', promptVersions: { classify: 'mock-v1', extract: 'mock-v1' } },
    rules: { claimDeadlineYears: 3, autoApproveLimit: 1_000_000 },
    confidenceThreshold: 0.8,
    cost: { estimateMaxUsd: null, actualUsd: 0, llmCalls: 0 },
    notes: [],
  };

  it('재현 정보와 해당 없음을 표시하고 NaN을 쓰지 않음', () => {
    const markdown = renderMarkdown(buildReport(meta, computeMetrics([cases[1], cases[2]].filter((c) => c !== undefined))));
    expect(markdown).toContain('| 생성 시드와 기준일 | 42, 2026-11-30 |');
    expect(markdown).toContain('청구 기한 3년, 자동 승인 한도 1,000,000원');
    expect(markdown).toContain(NOT_APPLICABLE);
    expect(markdown).not.toContain('NaN');
  });

  it('잘못된 자동 승인 표에 틀린 필드와 주입 종류 표시', () => {
    const markdown = renderMarkdown(buildReport(meta, computeMetrics(cases)));
    expect(markdown).toContain('| set-0004 | L1 | R-06 | 위반 놓침, 핵심 필드 오독 | CLAIM_FORM.claimAmount: 48000 → 84000 | valueChange |');
    expect(markdown).toContain('| CLAIM_FORM | claimAmount | 핵심 | 1 | L1 1 | valueChange 1 |');
    expect(markdown).toContain('| 평가셋 버전과 분할 | seed42-n1-00000000, 개발용 |');
    expect(markdown).not.toContain(HOLDOUT_WARNING);
  });

  it('홀드아웃 리포트는 제목 접두어와 경고 표시', () => {
    const holdoutMeta: ReportMeta = { ...meta, title: reportTitle('테스트 리포트', 'holdout'), dataset: { ...meta.dataset, split: 'holdout' } };
    const markdown = renderMarkdown(buildReport(holdoutMeta, computeMetrics(cases)));
    expect(markdown.startsWith('# [홀드아웃] 테스트 리포트')).toBe(true);
    expect(markdown).toContain(`> ${HOLDOUT_WARNING}`);
    expect(markdown).toContain('홀드아웃');
  });
});

describe('misreadFieldDistribution', () => {
  const misread = (docId: string, field: string, injected: string[]) => ({ docId, field, expected: 1, actual: 2, ok: false, isNull: false, weight: 'CORE' as const, injected });

  it('문서 유형.필드별 claim 수, 단계별, 주입 종류별 집계 (주입 없음은 NONE)', () => {
    const stats = misreadFieldDistribution([
      { setId: 'set-0001', level: 1, scenario: 'NORMAL', kinds: ['CORE_MISREAD'], violations: [], misreads: [misread('set-0001-RECEIPT', 'paidAmount', ['valueChange'])] },
      { setId: 'set-0002', level: 3, scenario: 'NORMAL', kinds: ['CORE_MISREAD'], violations: [], misreads: [misread('set-0002-RECEIPT', 'paidAmount', []), misread('set-0002-BANK_COPY', 'maskedAccountNumber', ['valueChange'])] },
    ]);

    expect(stats).toEqual([
      { documentType: 'RECEIPT', field: 'paidAmount', weight: 'CORE', claims: 2, byLevel: { L1: 1, L3: 1 }, byInjected: { valueChange: 1, NONE: 1 } },
      { documentType: 'BANK_COPY', field: 'maskedAccountNumber', weight: 'CORE', claims: 1, byLevel: { L3: 1 }, byInjected: { valueChange: 1 } },
    ]);
  });

  it('오류가 없으면 빈 배열', () => {
    expect(misreadFieldDistribution([])).toEqual([]);
  });
});

describe('핵심 필드와 비핵심 필드 (SPEC 6.5)', () => {
  const items = [{ name: '진찰료', amount: 18000 }, { name: '검사료', amount: 30000 }];
  const bill: ItemizedBill = { type: 'ITEMIZED_BILL', hospital: '가온의원', treatmentDate: '2026-11-15', items, total: 48000 };

  function billCase(setId: string, actual: ItemizedBill, overrides: Partial<EvalCase> = {}): EvalCase {
    return {
      setId,
      level: 1,
      route: 'AUTO_APPROVED',
      label: {
        setId,
        scenario: 'NORMAL',
        variant: null,
        documents: [{ docId: `${setId}-ITEMIZED_BILL`, fields: bill }],
        expected: { violations: [], route: 'AUTO_APPROVED', duplicateOf: null },
      },
      documents: [{ docId: `${setId}-ITEMIZED_BILL`, predictedType: 'ITEMIZED_BILL', fields: actual, reasons: [], injected: [] }],
      ...overrides,
    };
  }

  it('items 항목명만 다르면 비핵심, 금액이나 행 수가 다르면 핵심', () => {
    expect(misreadWeight('ITEMIZED_BILL', 'items', items, [{ name: '진철료', amount: 18000 }, { name: '검사료', amount: 30000 }])).toBe('NON_CORE');
    expect(misreadWeight('ITEMIZED_BILL', 'items', items, [{ name: '진찰료', amount: 16000 }, { name: '검사료', amount: 30000 }])).toBe('CORE');
    expect(misreadWeight('ITEMIZED_BILL', 'items', items, [{ name: '진찰료', amount: 18000 }])).toBe('CORE');
    expect(misreadWeight('ITEMIZED_BILL', 'items', items, null)).toBe('CORE');
    expect(misreadWeight('ITEMIZED_BILL', 'total', 48000, 46000)).toBe('CORE');
    expect(misreadWeight('BANK_COPY', 'maskedAccountNumber', '110-***-123456', '110-***-128456')).toBe('CORE');
  });

  it('compareFields는 맞은 필드의 weight를 null로 둠', () => {
    const matches = compareFields(bill, { ...bill, total: 46000 });
    expect(matches.find((m) => m.field === 'total')?.weight).toBe('CORE');
    expect(matches.find((m) => m.field === 'hospital')?.weight).toBeNull();
  });

  // G 항목명만 오독, H 금액 오독, I 행 누락, J 정상 검수(오탐)
  const nameOnly = billCase('set-0011', { ...bill, items: [{ name: '진철료', amount: 18000 }, { name: '검사료', amount: 30000 }] });
  const amount = billCase('set-0012', { ...bill, items: [{ name: '진찰료', amount: 16000 }, { name: '검사료', amount: 30000 }] });
  const rowMissing = billCase('set-0013', { ...bill, items: [{ name: '진찰료', amount: 18000 }] });
  const reviewed = billCase('set-0014', bill, { route: 'NEEDS_REVIEW' });
  const metrics = computeMetrics([nameOnly, amount, rowMissing, reviewed]);
  const { claims } = metrics.overall;

  it('자동 승인 오류율은 핵심 오독 H, I만 세고 v1은 G까지 셈', () => {
    expect(claims.autoApproveError).toMatchObject({ numerator: 2, denominator: 3 });
    expect(claims.coreMisread).toMatchObject({ numerator: 2, denominator: 3 });
    expect(claims.nonCoreMisread).toMatchObject({ numerator: 1, denominator: 3 });
    expect(claims.autoApproveErrorV1).toMatchObject({ numerator: 3, denominator: 3 });
  });

  it('두 자동 처리율: 정상 4건 중 자동 승인 3, 전체도 같은 입력이라 3/4', () => {
    expect(claims.autoProcessingNormal).toMatchObject({ numerator: 3, denominator: 4 });
    expect(claims.autoProcessing).toMatchObject({ numerator: 3, denominator: 4 });
  });

  it('비핵심만 틀린 claim은 오류 목록이 아니라 비핵심 목록에 기록', () => {
    expect(metrics.autoApproveErrors.map((e) => e.setId)).toEqual(['set-0012', 'set-0013']);
    expect(metrics.nonCoreMisreads.map((e) => [e.setId, e.kinds])).toEqual([['set-0011', []]]);
    expect(metrics.autoApproveErrorFields.map((f) => [f.field, f.weight, f.claims])).toEqual([
      ['items', 'CORE', 2],
      ['items', 'NON_CORE', 1],
    ]);
  });

  it('필드 정확도는 구분과 무관하게 items를 한 필드로 셈', () => {
    expect(metrics.overall.fields.accuracy).toMatchObject({ numerator: 13, denominator: 16 });
  });

  it('마크다운에 비핵심 표시와 별도 표', () => {
    const markdown = renderMarkdown(buildReport({
      title: 't', mode: 'mock', injection: { name: '주입 없음', seed: null, rates: {} }, generatedAt: 'x', gitCommit: null,
      dataset: { version: 'v', split: 'dev', seed: 42, referenceDate: 'd', scenarioCounts: {}, evaluatedSets: 4, claims: 4, documents: 4, levels: [1], auxiliarySets: [] },
      model: { id: 'mock', promptVersions: { classify: 'mock-v1', extract: 'mock-v1' } }, rules: { claimDeadlineYears: 3, autoApproveLimit: 1 },
      confidenceThreshold: 0.8, cost: { estimateMaxUsd: null, actualUsd: 0, llmCalls: 0 }, notes: [], recomputedAt: '2026-12-17T00:00:00.000Z',
    }, metrics));
    expect(markdown).toContain('| set-0011 | L1 | NORMAL | 비핵심 필드 오독 | ITEMIZED_BILL.items (비핵심):');
    expect(markdown).toContain('| 자동 처리율 (정상 claim 기준) | 75.0% (3/4) |');
    expect(markdown).toContain('| 재집계 시각 (현재 지표 정의) | 2026-12-17T00:00:00.000Z |');
  });
});
