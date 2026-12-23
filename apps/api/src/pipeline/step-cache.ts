import { z } from 'zod';
import type { Prisma, PrismaClient } from '../generated/prisma/client';

// 평가 이어 실행용 모델 단계 결과 보관과 복원 (SPEC 6.6)

const CACHED_STEPS = ['QUALITY', 'CLASSIFY', 'EXTRACT', 'JUDGE'] as const;

const storedStepSchema = z.object({
  // 결과를 만든 문서, llm_calls 조회에 씀
  documentId: z.uuid(),
  step: z.enum(CACHED_STEPS),
  contentHash: z.string(),
  result: z.json(),
});
export const storedStepsSchema = z.array(storedStepSchema);
export type StoredStep = z.infer<typeof storedStepSchema>;

type Db = Pick<PrismaClient, 'claim' | 'document' | 'pipelineStep'>;

const keyOf = (step: StoredStep) => `${step.step}:${step.contentHash}`;

export function mergeSteps(previous: readonly StoredStep[], next: readonly StoredStep[]): StoredStep[] {
  const byKey = new Map<string, StoredStep>();
  for (const step of [...previous, ...next]) if (!byKey.has(keyOf(step))) byKey.set(keyOf(step), step);
  return [...byKey.values()];
}

// 단계 행이 참조할 보관용 문서, 유형과 실제 파일 해시가 없어 R-03 비교 대상이 아님
export function cacheHolders(steps: readonly StoredStep[]): { id: string; type: null; fileHash: string; s3Key: string }[] {
  return [...new Set(steps.map((step) => step.documentId))].map((id) => ({ id, type: null, fileHash: `cache-${id}`, s3Key: 'cache' }));
}

export async function readSucceededSteps(db: Db): Promise<StoredStep[]> {
  const rows = await db.pipelineStep.findMany({
    where: { status: 'SUCCEEDED', step: { in: [...CACHED_STEPS] }, contentHash: { not: null } },
    select: { documentId: true, step: true, contentHash: true, result: true },
  });
  return storedStepsSchema.parse(rows);
}

// 비운 테이블에 이전 결과를 내용 단계 캐시로 넣음
export async function seedSteps(db: Db, steps: readonly StoredStep[]): Promise<void> {
  if (steps.length === 0) return;
  const claim = await db.claim.create({ data: { status: 'CLOSED' } });
  await db.document.createMany({ data: cacheHolders(steps).map((doc) => ({ ...doc, claimId: claim.id })) });
  await db.pipelineStep.createMany({
    data: steps.map((step) => ({ ...step, result: step.result as Prisma.InputJsonValue, status: 'SUCCEEDED' as const, finishedAt: new Date() })),
  });
}
