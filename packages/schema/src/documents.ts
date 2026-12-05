import { z } from 'zod';
import { isoDateSchema, readable, textSchema, wonSchema } from './common.js';
import type { DocumentType } from './document-type.js';

// SPEC 3절 문서 유형별 추출 스키마, 모델 출력은 extractedDocumentSchema로 검증 후 사용

// 숫자, 하이픈, * 만 허용하고 * 를 1개 이상 포함해 원본 계좌번호 저장 차단
export const maskedAccountNumberSchema = z
  .string()
  .trim()
  .regex(/^[0-9*-]+$/, '숫자, 하이픈, * 만 허용')
  .refine((value) => value.includes('*'), '마스킹되지 않은 계좌번호');

// 보험금 청구서
export const claimFormSchema = z.object({
  type: z.literal('CLAIM_FORM'),
  claimant: readable(textSchema),
  claimDate: readable(isoDateSchema),
  claimAmount: readable(wonSchema),
  accountHolder: readable(textSchema),
});

// 진료비 세부내역 항목
export const billItemSchema = z.object({
  name: readable(textSchema),
  amount: readable(wonSchema),
});

// 진료비 세부내역서, items 합계와 total 일치 여부는 R-01에서 판정
export const itemizedBillSchema = z.object({
  type: z.literal('ITEMIZED_BILL'),
  hospital: readable(textSchema),
  treatmentDate: readable(isoDateSchema),
  items: readable(z.array(billItemSchema).min(1)),
  total: readable(wonSchema),
});

// 진료비 영수증
export const receiptSchema = z.object({
  type: z.literal('RECEIPT'),
  hospital: readable(textSchema),
  treatmentDate: readable(isoDateSchema),
  patientName: readable(textSchema),
  paidAmount: readable(wonSchema),
});

// 통장 사본
export const bankCopySchema = z.object({
  type: z.literal('BANK_COPY'),
  accountHolder: readable(textSchema),
  maskedAccountNumber: readable(maskedAccountNumberSchema),
});

// 분류 결과로 추출 스키마 선택, DOCUMENT_TYPES 전체를 빠짐없이 덮는지 컴파일 시점에 확인
export const documentSchemas = {
  CLAIM_FORM: claimFormSchema,
  ITEMIZED_BILL: itemizedBillSchema,
  RECEIPT: receiptSchema,
  BANK_COPY: bankCopySchema,
} as const satisfies Record<DocumentType, z.ZodObject>;

// type 필드로 판별하는 추출 결과
export const extractedDocumentSchema = z.discriminatedUnion('type', [
  claimFormSchema,
  itemizedBillSchema,
  receiptSchema,
  bankCopySchema,
]);

export type ClaimForm = z.infer<typeof claimFormSchema>;
export type BillItem = z.infer<typeof billItemSchema>;
export type ItemizedBill = z.infer<typeof itemizedBillSchema>;
export type Receipt = z.infer<typeof receiptSchema>;
export type BankCopy = z.infer<typeof bankCopySchema>;
export type ExtractedDocument = z.infer<typeof extractedDocumentSchema>;
