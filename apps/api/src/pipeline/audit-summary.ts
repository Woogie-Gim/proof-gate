import { z } from 'zod';
import type { Prisma } from '../generated/prisma/client';
import type { PipelineStepName } from '../generated/prisma/enums';

// 감사 로그에 남길 단계 결과 요약, 허용한 항목만 남기고 추출값, 규칙 근거, 오류 원문은 제외 (SPEC 7.2)
// 전체 결과는 감사 로그의 stepId로 pipeline_steps에서 조회

const ruleSummary = z.object({ ruleId: z.string(), applicable: z.boolean(), passed: z.boolean(), code: z.string().nullable() });

const SUMMARY_SCHEMAS: Partial<Record<PipelineStepName, z.ZodType<Prisma.InputJsonObject>>> = {
  MASK: z.object({ mode: z.string() }),
  QUALITY: z.object({ ok: z.boolean(), score: z.number().optional(), grade: z.string().optional() }),
  CLASSIFY: z.object({ ok: z.boolean(), type: z.string().optional(), attempts: z.number() }),
  EXTRACT: z.object({
    type: z.string(),
    runs: z.array(z.object({ ok: z.boolean(), attempts: z.number() })),
    fieldConfidence: z.record(z.string(), z.number()),
    nullFields: z.array(z.string()),
    documentConfidence: z.number(),
    schemaInvalid: z.boolean(),
  }),
  JUDGE: z.object({ judgments: z.array(z.object({ field: z.string(), ok: z.boolean(), attempts: z.number() })) }),
  VALIDATE: z.object({ violations: z.array(z.string()), checks: z.array(ruleSummary) }),
  ROUTE: z.object({
    route: z.string(),
    reasons: z.array(z.string()),
    documentConfidence: z.number(),
    threshold: z.number(),
    quality: z.object({ score: z.number(), grade: z.string(), known: z.boolean() }).optional(),
    formatViolations: z.array(z.string()).optional(),
    confidenceVersion: z.string().optional(),
  }),
  POST: z.object({ claimId: z.string(), entryId: z.string(), duplicate: z.boolean() }),
};

// 허용 목록이 없는 단계나 형식이 다른 결과는 null
export function auditSummary(step: PipelineStepName, result: unknown): Prisma.InputJsonObject | null {
  const parsed = SUMMARY_SCHEMAS[step]?.safeParse(result);
  return parsed?.success ? parsed.data : null;
}
