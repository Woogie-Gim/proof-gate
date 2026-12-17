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
  runs: z.array(z.object({ ok: z.boolean(), fields: extractedDocumentSchema.nullable(), attempts: z.int() })).optional(),
  calls: z
    .array(z.object({ step: z.string(), success: z.boolean(), inputTokens: z.int(), outputTokens: z.int(), costUsd: z.number(), latencyMs: z.int() }))
    .optional(),
});

export const evalCaseSchema = z.object({
  setId: z.string(),
  level: z.number().int(),
  label: claimSetLabelSchema,
  route: z.enum(['AUTO_APPROVED', 'NEEDS_REVIEW']),
  documents: z.array(evalDocumentSchema),
  durationMs: z.number().optional(),
});

export function parseEvalCases(value: unknown): EvalCase[] {
  return z.array(evalCaseSchema).parse(value);
}
