import { describe, expect, it } from 'vitest';
import { DOCUMENT_TYPES, type DocumentType } from './document-type.js';
import { documentSchemas, extractedDocumentSchema, type ExtractedDocument } from './documents.js';

// 모든 값은 가짜, 실제 개인정보와 의료기록 미사용
const samples = {
  CLAIM_FORM: {
    type: 'CLAIM_FORM',
    claimant: '김가명',
    claimDate: '2026-11-20',
    claimAmount: 48000,
    accountHolder: '김가명',
  },
  ITEMIZED_BILL: {
    type: 'ITEMIZED_BILL',
    hospital: '가상의원',
    treatmentDate: '2026-11-15',
    items: [
      { name: '진찰료', amount: 18000 },
      { name: '검사료', amount: 30000 },
    ],
    total: 48000,
  },
  RECEIPT: {
    type: 'RECEIPT',
    hospital: '가상의원',
    treatmentDate: '2026-11-15',
    patientName: '김가명',
    paidAmount: 48000,
  },
  BANK_COPY: {
    type: 'BANK_COPY',
    accountHolder: '김가명',
    maskedAccountNumber: '000-****-0000',
  },
} as const satisfies Record<DocumentType, ExtractedDocument>;

// 통장 사본은 금액과 날짜 필드가 없음
const amountFields: Record<DocumentType, readonly string[]> = {
  CLAIM_FORM: ['claimAmount'],
  ITEMIZED_BILL: ['total'],
  RECEIPT: ['paidAmount'],
  BANK_COPY: [],
};

const dateFields: Record<DocumentType, readonly string[]> = {
  CLAIM_FORM: ['claimDate'],
  ITEMIZED_BILL: ['treatmentDate'],
  RECEIPT: ['treatmentDate'],
  BANK_COPY: [],
};

function fieldsOf(type: DocumentType): string[] {
  return Object.keys(samples[type]).filter((key) => key !== 'type');
}

function withField(type: DocumentType, key: string, value: unknown): Record<string, unknown> {
  return { ...samples[type], [key]: value };
}

function without(type: DocumentType, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(samples[type]).filter(([k]) => k !== key));
}

// 실패해야 하는 입력의 첫 이슈 경로 반환
function failPath(input: unknown): PropertyKey[] {
  const result = extractedDocumentSchema.safeParse(input);
  expect(result.success).toBe(false);
  return result.error?.issues[0]?.path ?? [];
}

describe.each(DOCUMENT_TYPES)('%s', (type) => {
  it('정상 샘플 통과, type으로 유형 판별', () => {
    const parsed = extractedDocumentSchema.parse(samples[type]);
    expect(parsed).toEqual(samples[type]);
    expect(parsed.type).toBe(type);
    expect(documentSchemas[type].safeParse(samples[type]).success).toBe(true);
  });

  it.each(fieldsOf(type))('필수 키 %s 누락 시 거부', (key) => {
    expect(failPath(without(type, key))).toEqual([key]);
  });

  it.each(fieldsOf(type))('%s 를 읽지 못한 경우 null 허용', (key) => {
    expect(extractedDocumentSchema.safeParse(withField(type, key, null)).success).toBe(true);
  });

  it.each(fieldsOf(type))('%s 에 undefined 거부, null과 구분', (key) => {
    expect(failPath(withField(type, key, undefined))).toEqual([key]);
  });

  describe.skipIf(amountFields[type].length === 0)('금액', () => {
    it.each(
      amountFields[type].flatMap((key) => [
        [key, -1],
        [key, 1500.5],
        [key, '48000'],
        [key, Number.MAX_SAFE_INTEGER + 2],
      ]),
    )('%s = %s 거부', (key, value) => {
      expect(failPath(withField(type, String(key), value))).toEqual([key]);
    });

    it.each(amountFields[type])('%s = 0 허용', (key) => {
      expect(extractedDocumentSchema.safeParse(withField(type, key, 0)).success).toBe(true);
    });
  });

  describe.skipIf(dateFields[type].length === 0)('날짜', () => {
    it.each(
      dateFields[type].flatMap((key) =>
        ['2026/11/15', '20261115', '2026-11-15T09:00:00Z', '2026-02-30', '2025-02-29', '2026-13-01', ''].map(
          (value) => [key, value],
        ),
      ),
    )('%s = "%s" 거부', (key, value) => {
      expect(failPath(withField(type, key, value))).toEqual([key]);
    });
  });
});

describe('알 수 없는 문서 유형', () => {
  it.each(['INVOICE', 'receipt', '', null])('type = %s 거부', (value) => {
    expect(failPath({ ...samples.RECEIPT, type: value })).toEqual(['type']);
  });

  it('type 누락 거부', () => {
    expect(failPath(without('RECEIPT', 'type'))).toEqual(['type']);
  });

  it('다른 유형의 필드로는 통과하지 않음', () => {
    expect(extractedDocumentSchema.safeParse({ ...samples.RECEIPT, type: 'CLAIM_FORM' }).success).toBe(false);
  });
});

describe('세부 형식', () => {
  it.each(['', '   '])('이름 "%s" 거부', (value) => {
    expect(failPath(withField('RECEIPT', 'patientName', value))).toEqual(['patientName']);
  });

  it('이름 앞뒤 공백 제거', () => {
    const parsed = extractedDocumentSchema.parse(withField('RECEIPT', 'patientName', '  김가명 '));
    expect(parsed.type === 'RECEIPT' && parsed.patientName).toBe('김가명');
  });

  it('세부내역 항목 금액 소수 거부, 경로는 items.0.amount', () => {
    const items = [{ name: '진찰료', amount: 18000.5 }];
    expect(failPath(withField('ITEMIZED_BILL', 'items', items))).toEqual(['items', 0, 'amount']);
  });

  it('세부내역 항목 빈 배열 거부', () => {
    expect(failPath(withField('ITEMIZED_BILL', 'items', []))).toEqual(['items']);
  });

  it('합계 불일치는 스키마에서 통과, R-01 규칙에서 판정', () => {
    expect(extractedDocumentSchema.safeParse(withField('ITEMIZED_BILL', 'total', 99999)).success).toBe(true);
  });

  it.each(['000-****-0000', '***-**-****'])('마스킹된 계좌번호 "%s" 허용', (value) => {
    expect(extractedDocumentSchema.safeParse(withField('BANK_COPY', 'maskedAccountNumber', value)).success).toBe(true);
  });

  it.each(['000-0000-0000', '0000000000', '000-****-00a0'])('마스킹 안 된 또는 형식 외 계좌번호 "%s" 거부', (value) => {
    expect(failPath(withField('BANK_COPY', 'maskedAccountNumber', value))).toEqual(['maskedAccountNumber']);
  });
});
