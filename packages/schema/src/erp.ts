import { z } from 'zod';
import { isoDateSchema, textSchema, wonSchema } from './common.js';
import { maskedAccountNumberSchema } from './documents.js';

// 모의 ERP MCP 도구 계약, 서버와 워커가 같은 스키마로 검증 (SPEC 7.12)

export const ERP_POST_ENTRY = 'erp.post_entry';
export const ERP_GET_ENTRY = 'erp.get_entry';

const idempotencyKeySchema = z.string().min(1).max(100);

// 전기 요청, 정의하지 않은 항목은 거부해 다른 개인정보가 섞이지 않게 함
export const postEntryInputSchema = z.strictObject({
  idempotencyKey: idempotencyKeySchema,
  claimId: z.uuid(),
  claimDate: isoDateSchema,
  amount: wonSchema,
  accountHolder: textSchema.max(100),
  // 통장 사본이 없는 청구는 null
  maskedAccountNumber: maskedAccountNumberSchema.max(50).nullable(),
});

export const postEntryResultSchema = z.object({
  entryId: z.uuid(),
  postedAt: z.iso.datetime(),
  // 같은 키로 이미 전기되어 기존 내역을 돌려준 경우 true
  duplicate: z.boolean(),
});

export const getEntryInputSchema = z.strictObject({ idempotencyKey: idempotencyKeySchema });

export const erpEntrySchema = postEntryInputSchema.extend({ entryId: z.uuid(), postedAt: z.iso.datetime() });
export const getEntryResultSchema = z.object({ entry: erpEntrySchema.nullable() });

// 도구 오류(isError) 본문, 입력 값은 넣지 않음
export const ERP_ERROR_CODES = ['IDEMPOTENCY_CONFLICT', 'INTERNAL'] as const;
export const erpToolErrorSchema = z.object({ code: z.enum(ERP_ERROR_CODES) });

export type PostEntryInput = z.infer<typeof postEntryInputSchema>;
export type PostEntryResult = z.infer<typeof postEntryResultSchema>;
export type ErpEntry = z.infer<typeof erpEntrySchema>;
export type ErpErrorCode = (typeof ERP_ERROR_CODES)[number];
