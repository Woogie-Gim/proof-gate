import type { BankCopy, ClaimForm, ExtractedDocument, Receipt } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { analyzeRealRun, classifyErrorPattern, renderAnalysisMarkdown } from './analysis.js';
import type { EvalCase, EvalDocument, ExtractRunRecord } from './types.js';

// 청구서 4필드 + 통장 사본 2필드, claim당 6필드인 손계산용 입력

const claimForm: ClaimForm = { type: 'CLAIM_FORM', claimant: '김하늘', claimDate: '2026-11-20', claimAmount: 48000, accountHolder: '김하늘' };
const bankCopy: BankCopy = { type: 'BANK_COPY', accountHolder: '김하늘', maskedAccountNumber: '110-***-123456' };
const receipt: Receipt = { type: 'RECEIPT', hospital: '가온의원', treatmentDate: '2026-11-15', patientName: '김하늘', paidAmount: 48000 };

const ok = (fields: ExtractedDocument, attempts = 1): ExtractRunRecord => ({ ok: true, fields, attempts });
const failed: ExtractRunRecord = { ok: false, fields: null, attempts: 2 };

function doc(docId: string, fields: ExtractedDocument | null, runs: ExtractRunRecord[], predictedType = fields?.type ?? null): EvalDocument {
  return { docId, predictedType, fields, reasons: [], injected: [], runs, calls: [] };
}

function evalCase(setId: string, level: number, documents: (id: string) => EvalDocument[]): EvalCase {
  return {
    setId,
    level,
    route: 'NEEDS_REVIEW',
    label: {
      setId,
      scenario: 'NORMAL',
      variant: null,
      documents: [
        { docId: `${setId}-CLAIM_FORM`, fields: claimForm },
        { docId: `${setId}-BANK_COPY`, fields: bankCopy },
      ],
      expected: { violations: [], route: 'AUTO_APPROVED', duplicateOf: null },
    },
    documents: documents(setId),
  };
}

const misreadBank: BankCopy = { ...bankCopy, maskedAccountNumber: '110-***-128456' };
const cases: EvalCase[] = [
  // 1 계좌번호를 두 회차가 같은 오답으로 읽음 (체계적 오독)
  evalCase('set-0001', 1, (id) => [
    doc(`${id}-CLAIM_FORM`, claimForm, [ok(claimForm), ok(claimForm)]),
    doc(`${id}-BANK_COPY`, misreadBank, [ok(misreadBank), ok(misreadBank)]),
  ]),
  // 2 청구 금액 1회차만 자릿수 오독(회차 불일치), 통장 사본 1회차 예금주 null
  evalCase('set-0002', 2, (id) => [
    doc(`${id}-CLAIM_FORM`, { ...claimForm, claimAmount: 4800 }, [ok({ ...claimForm, claimAmount: 4800 }), ok(claimForm)]),
    doc(`${id}-BANK_COPY`, { ...bankCopy, accountHolder: null }, [ok({ ...bankCopy, accountHolder: null }), ok(bankCopy)]),
  ]),
  // 3 청구서를 영수증으로 오분류, 통장 사본 1회차 형식 실패 후 2회차 채택
  evalCase('set-0003', 3, (id) => [
    doc(`${id}-CLAIM_FORM`, receipt, [ok(receipt), ok(receipt)], 'RECEIPT'),
    doc(`${id}-BANK_COPY`, bankCopy, [failed, ok(bankCopy)]),
  ]),
];

describe('analyzeRealRun 손계산 3 claim', () => {
  const analysis = analyzeRealRun(cases, { mockRate: 0.03 });

  it('회차 일치: 비교 가능 11필드 중 일치 10, 일치 중 오답 1 (계좌번호), 오답 2 중 일치 1', () => {
    const { overall } = analysis.agreement;
    expect(overall.comparable).toBe(11);
    expect(overall.agreed).toMatchObject({ numerator: 10, denominator: 11 });
    expect(overall.agreedWrong).toMatchObject({ numerator: 1, denominator: 10 });
    expect(overall.wrongAgreed).toMatchObject({ numerator: 1, denominator: 2 });
    expect(analysis.agreement.byLevel.L3?.comparable).toBe(0);
    expect(analysis.agreement.byDocumentType.BANK_COPY?.agreedWrong).toMatchObject({ numerator: 1, denominator: 3 });
  });

  it('필드 정확도 18필드 중 11, null 5 (예금주 1 + 오분류 4)', () => {
    const cf = analysis.fieldAccuracy.find((r) => r.documentType === 'CLAIM_FORM' && r.field === 'claimAmount');
    expect(cf?.accuracy).toMatchObject({ numerator: 1, denominator: 3 });
    expect(cf?.byLevel.L1?.accuracy).toMatchObject({ numerator: 1, denominator: 1 });
    const total = analysis.fieldAccuracy.reduce((sum, r) => sum + r.accuracy.numerator, 0);
    const nulls = analysis.fieldAccuracy.reduce((sum, r) => sum + r.nullRate.numerator, 0);
    expect([total, nulls]).toEqual([11, 5]);
  });

  it('오답 패턴: 오분류 4, 숫자 교체 1(회차 일치), 자릿수 1, null 1', () => {
    const byPattern = Object.fromEntries(analysis.patterns.map((p) => [p.pattern, [p.fields, p.agreed]]));
    expect(byPattern).toEqual({ MISCLASSIFIED: [4, 0], DIGIT_SUBSTITUTION: [1, 1], DIGIT_COUNT: [1, 0], NULL: [1, 0] });
    expect(analysis.patterns[0]?.pattern).toBe('MISCLASSIFIED');
    const digit = analysis.patterns.find((p) => p.pattern === 'DIGIT_SUBSTITUTION');
    expect(digit?.examples[0]).toMatchObject({ docId: 'set-0001-BANK_COPY', actual: '110-***-128456', otherRun: '110-***-128456', agreed: true });
  });

  it('모의 주입 종류 대응 문서 비율은 6문서 중 각 1, 형식 위반 모의 가정은 두 시도 모두 실패 확률', () => {
    const analogs = Object.fromEntries(analysis.injectionAnalogs.map((a) => [a.kind, a.documents.numerator]));
    expect(analogs).toEqual({ valueChange: 1, nullField: 1, formatViolation: 1, runMismatch: 1, misclassify: 1 });
    expect(analysis.injectionAnalogs.find((a) => a.kind === 'formatViolation')?.mockAssumption).toBeCloseTo(1 - (1 - 0.0009) ** 2, 10);
    expect(analysis.documentsFullyAgreed).toMatchObject({ numerator: 2, denominator: 6 });
    expect(analysis.formatRetry).toMatchObject({ numerator: 1, denominator: 6 });
  });

  it('불일치 필드 목록과 필드별 수, 단계별 주입 대응 비율', () => {
    expect(analysis.mismatches).toEqual([
      {
        setId: 'set-0002',
        level: 2,
        docId: 'set-0002-CLAIM_FORM',
        documentType: 'CLAIM_FORM',
        field: 'claimAmount',
        expected: 48000,
        run1: 4800,
        run2: 48000,
        run1Correct: false,
        run2Correct: true,
      },
    ]);
    const amount = analysis.mismatchByField.find((s) => s.documentType === 'CLAIM_FORM' && s.field === 'claimAmount');
    expect(amount?.mismatched.display).toBe('50.0% (1/2)');
    expect(amount?.neitherCorrect).toBe(0);
    const runMismatch = (level: string) => analysis.injectionAnalogsByLevel[level]?.find((a) => a.kind === 'runMismatch')?.documents.display;
    expect(runMismatch('L1')).toBe('0.0% (0/2)');
    expect(runMismatch('L2')).toBe('50.0% (1/2)');
  });

  it('마크다운 부록에 일치 표와 대표 사례', () => {
    const markdown = renderAnalysisMarkdown(analysis);
    expect(markdown).toContain('| 전체 | 11 | 90.9% (10/11) | 10.0% (1/10) | 50.0% (1/2) |');
    expect(markdown).toContain('set-0001-BANK_COPY L1 maskedAccountNumber: "110-***-123456" → "110-***-128456" / "110-***-128456"');
    expect(markdown).not.toContain('NaN');
  });
});

describe('classifyErrorPattern', () => {
  const base = { classified: true, schemaFailedRun: false } as const;
  const pattern = (type: ExtractedDocument['type'], field: string, expected: unknown, actual: unknown) => classifyErrorPattern({ ...base, type, field, expected, actual });

  it('문자열: 공백, 잘림, 같은 길이 글자 혼동, 기타', () => {
    expect(pattern('RECEIPT', 'hospital', '가온의원', '가온 의원')).toBe('SPACING');
    expect(pattern('RECEIPT', 'hospital', '가온내과의원', '가온내과')).toBe('TRUNCATION');
    expect(pattern('RECEIPT', 'patientName', '김하늘', '김하눌')).toBe('CHAR_CONFUSION');
    expect(pattern('RECEIPT', 'hospital', '가온의원', '나래한의원')).toBe('OTHER');
  });

  it('날짜, 계좌번호 마스킹 위치와 숫자, 타입 다름', () => {
    expect(pattern('RECEIPT', 'treatmentDate', '2026-11-15', '2026-11-16')).toBe('DATE_MISREAD');
    expect(pattern('BANK_COPY', 'maskedAccountNumber', '110-***-123456', '110-12*-**3456')).toBe('MASK_PATTERN');
    expect(pattern('BANK_COPY', 'maskedAccountNumber', '110-***-123456', '110-***-128456')).toBe('DIGIT_SUBSTITUTION');
    expect(pattern('BANK_COPY', 'maskedAccountNumber', '518-****-***524', '518-****-****524')).toBe('MASK_PATTERN');
    expect(pattern('BANK_COPY', 'maskedAccountNumber', '110-***-123456', '110-***-12345')).toBe('TRUNCATION');
    expect(pattern('RECEIPT', 'paidAmount', 48000, '48000')).toBe('FORMAT');
  });

  it('items: 행 수, 금액, 항목명', () => {
    const items = [{ name: '진찰료', amount: 18000 }, { name: '검사료', amount: 30000 }];
    expect(pattern('ITEMIZED_BILL', 'items', items, items.slice(0, 1))).toBe('ITEMS_ROWS');
    expect(pattern('ITEMIZED_BILL', 'items', items, [{ name: '진찰료', amount: 16000 }, items[1]])).toBe('ITEMS_AMOUNT');
    expect(pattern('ITEMIZED_BILL', 'items', items, [{ name: '진철료', amount: 18000 }, items[1]])).toBe('ITEMS_NAME');
  });

  it('null은 회차 스키마 실패가 있으면 형식 문제, 오분류가 가장 먼저', () => {
    expect(classifyErrorPattern({ ...base, type: 'RECEIPT', field: 'hospital', expected: '가온의원', actual: null })).toBe('NULL');
    expect(classifyErrorPattern({ ...base, schemaFailedRun: true, type: 'RECEIPT', field: 'hospital', expected: '가온의원', actual: null })).toBe('FORMAT');
    expect(classifyErrorPattern({ ...base, classified: false, type: 'RECEIPT', field: 'hospital', expected: '가온의원', actual: null })).toBe('MISCLASSIFIED');
  });
});
