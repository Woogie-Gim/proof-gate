import { parseArgs } from 'node:util';
import { scriptArgs } from '@proofgate/eval';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue } from 'bullmq';
import { config } from 'dotenv';
import { z } from 'zod';
import { PrismaClient } from '../src/generated/prisma/client';
import { PipelineQueueService } from '../src/queue/pipeline-queue.service';
import { PIPELINE_QUEUE } from '../src/queue/queue.constants';
import { toRedisOptions } from '../src/queue/queue.module';

// ERP 전기가 최종 실패한 청구를 다시 등록, 실제 전기는 워커가 실행 (SPEC 7.12)
// 예: pnpm --filter api erp:retry -- --claim <청구 ID>, 생략하면 실패한 청구 전체

config({ path: ['../../.env', '.env'], quiet: true });

const { values } = parseArgs({ args: scriptArgs(), options: { claim: { type: 'string' } } });

async function main(): Promise<void> {
  const env = z.object({ DATABASE_URL: z.url(), REDIS_URL: z.url() }).parse(process.env);
  const claimId = z.uuid().optional().parse(values.claim);
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
  const queue = new Queue(PIPELINE_QUEUE, { connection: toRedisOptions(env.REDIS_URL) });
  try {
    const steps = await prisma.pipelineStep.findMany({
      where: { step: 'POST', status: 'FAILED', ...(claimId === undefined ? {} : { document: { claimId } }) },
      select: { documentId: true, error: true, attempts: true, document: { select: { claimId: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const pipelineQueue = new PipelineQueueService(queue);
    for (const step of steps) {
      await pipelineQueue.requeue(step.documentId, 'POST');
      console.log(`등록 claim=${step.document.claimId} 이전 사유=${step.error ?? '-'} 시도=${step.attempts}`);
    }
    console.log(`전기 재등록 ${steps.length}건`);
  } finally {
    await queue.close();
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
