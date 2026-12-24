import { type ExtractedDocument, wonSchema } from '@proofgate/schema';
import { z } from 'zod';

// 검수자 금액 수정, SPEC 7.11

const AMOUNT_FIELDS = ['claimAmount', 'total', 'paidAmount'] as const;

export const correctionSchema = z.discriminatedUnion('field', [
  z.strictObject({ field: z.enum(AMOUNT_FIELDS), amount: wonSchema }),
  // 세부내역서 항목 금액, itemIndex는 0부터
  z.strictObject({ field: z.literal('items'), itemIndex: z.int().nonnegative(), amount: wonSchema }),
]);

export type Correction = z.infer<typeof correctionSchema>;

// 감사 로그와 병합에 쓰는 필드 경로, 값은 포함하지 않음
export function correctionPath(correction: Correction): string {
  return correction.field === 'items' ? `items[${correction.itemIndex}].amount` : correction.field;
}

// 문서 유형에 있는 금액 필드인지 확인, 항목은 추출된 행만 허용
export function isCorrectable(fields: ExtractedDocument, correction: Correction): boolean {
  if (correction.field === 'items') {
    return fields.type === 'ITEMIZED_BILL' && correction.itemIndex < (fields.items?.length ?? 0);
  }
  return correction.field in fields;
}

// 같은 필드는 마지막 값만 남김
export function mergeCorrections(existing: readonly Correction[], incoming: readonly Correction[]): Correction[] {
  const merged = new Map(existing.map((correction) => [correctionPath(correction), correction]));
  for (const correction of incoming) merged.set(correctionPath(correction), correction);
  return [...merged.values()];
}
