import { BadRequestException } from '@nestjs/common';
import { billItemSchema, documentSchemas, type DocumentType, type ExtractedDocument, isoDateSchema, textSchema, wonSchema } from '@proofgate/schema';
import { z } from 'zod';

// 검수자 필드 수정, SPEC 7.11

const nameValue = textSchema.max(100);
const itemsValue = z.array(z.strictObject({ name: nameValue, amount: wonSchema })).min(1).max(100);

// 유형별 수정 가능한 금액, 이름, 날짜 필드와 값 형식, 빈 값(null)으로는 수정하지 못함
const CORRECTABLE_FIELDS: Record<DocumentType, Record<string, z.ZodType<CorrectionValue>>> = {
  CLAIM_FORM: { claimant: nameValue, claimDate: isoDateSchema, claimAmount: wonSchema, accountHolder: nameValue },
  ITEMIZED_BILL: { hospital: nameValue, treatmentDate: isoDateSchema, items: itemsValue, total: wonSchema },
  RECEIPT: { hospital: nameValue, treatmentDate: isoDateSchema, patientName: nameValue, paidAmount: wonSchema },
  BANK_COPY: { accountHolder: nameValue },
};

const correctionValueSchema = z.union([z.string(), z.number(), z.array(billItemSchema)]);
type CorrectionValue = z.infer<typeof correctionValueSchema>;

// 요청 형식, 값 형식은 문서 유형을 안 뒤 parseCorrections가 검증
export const correctionInputSchema = z.strictObject({ field: z.string().min(1).max(50), value: z.unknown() });
// review_tasks.corrections 저장 형식
export const correctionsSchema = z.array(z.object({ field: z.string(), value: correctionValueSchema }));
export type Correction = z.infer<typeof correctionsSchema>[number];

// 유형에 맞는 필드와 값인지 확인, 오류 메시지에 입력 값은 넣지 않음
export function parseCorrections(type: DocumentType, input: readonly z.infer<typeof correctionInputSchema>[]): Correction[] {
  return input.map(({ field, value }) => {
    const schema = Object.hasOwn(CORRECTABLE_FIELDS[type], field) ? CORRECTABLE_FIELDS[type][field] : undefined;
    if (schema === undefined) {
      throw new BadRequestException(`이 문서에서 수정할 수 없는 필드: ${field}`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException(`${field} 형식 오류\n${z.prettifyError(parsed.error)}`);
    }
    return { field, value: parsed.data };
  });
}

// 같은 필드는 마지막 값만 남김
export function mergeCorrections(existing: readonly Correction[], incoming: readonly Correction[]): Correction[] {
  const merged = new Map(existing.map((correction) => [correction.field, correction]));
  for (const correction of incoming) merged.set(correction.field, correction);
  return [...merged.values()];
}

// 추출값에 수정값을 덮어쓴 문서, 추출값이 없으면(스키마 위반) 나머지 필드는 null
export function applyCorrections(type: DocumentType, fields: ExtractedDocument | null, corrections: readonly Correction[]): ExtractedDocument | null {
  if (corrections.length === 0) return fields;
  const schema = documentSchemas[type];
  const blank = Object.fromEntries(Object.keys(schema.shape).map((key) => [key, null]));
  return schema.parse({ ...blank, ...fields, ...Object.fromEntries(corrections.map(({ field, value }) => [field, value])), type });
}
