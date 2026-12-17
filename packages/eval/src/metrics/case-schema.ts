import { documentTypeSchema, extractedDocumentSchema } from '@proofgate/schema';
import { z } from 'zod';
import { claimSetLabelSchema } from '../label-schema.js';
import type { EvalCase } from './types.js';

// 저장된 claim 단위 원자료(.cases.json) 검증, 재집계와 분석 입력

export const evalDocumentSchema = z.object({
  docId: z.string(),
  predictedType: documentTypeSchema.nullable(),
  fields: extractedDocumentSchema.nullable(),
  reasons: z.array(z.string()),
  injected: z.array(z.string()),
});

export const evalCaseSchema = z.object({
  setId: z.string(),
  level: z.number().int(),
  label: claimSetLabelSchema,
  route: z.enum(['AUTO_APPROVED', 'NEEDS_REVIEW']),
  documents: z.array(evalDocumentSchema),
});

export function parseEvalCases(value: unknown): EvalCase[] {
  return z.array(evalCaseSchema).parse(value);
}
