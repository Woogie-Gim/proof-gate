import { extractedDocumentSchema } from '@proofgate/schema';
import { z } from 'zod';
import type { ResolvedContinuous } from '../confidence/continuous-confidence';

// 분기에 쓴 값과 신뢰도, review_tasks.snapshot에 저장해 상세 화면의 근거로 사용 (SPEC 7.11)
export const reviewSnapshotSchema = z.object({
  // 두 회차 모두 스키마 위반이면 null
  fields: extractedDocumentSchema.nullable(),
  fieldDetails: z.record(z.string(), z.object({ source: z.enum(['agree', 'adopted', 'pending', 'none']), confidence: z.number() })),
  formatViolations: z.array(z.string()),
  documentConfidence: z.number(),
  threshold: z.number(),
  confidenceVersion: z.string(),
  // 값을 만든 추출 모델과 프롬프트 버전
  model: z.string(),
  promptVersion: z.string(),
});

export type ReviewSnapshot = z.infer<typeof reviewSnapshotSchema>;

type SnapshotContext = Pick<ReviewSnapshot, 'threshold' | 'confidenceVersion' | 'model' | 'promptVersion'>;

export function buildReviewSnapshot(resolved: ResolvedContinuous, context: SnapshotContext): ReviewSnapshot {
  return {
    fields: resolved.fields,
    fieldDetails: Object.fromEntries(
      Object.entries(resolved.fieldDetails).map(([field, { source, confidence }]) => [field, { source, confidence }]),
    ),
    formatViolations: resolved.formatViolations.map((violation) => violation.field),
    documentConfidence: resolved.documentConfidence,
    ...context,
  };
}
