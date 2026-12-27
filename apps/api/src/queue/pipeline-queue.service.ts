import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { z } from 'zod';
import type { PipelineStepName } from '../generated/prisma/enums';
import { PIPELINE_QUEUE } from './queue.constants';

export const pipelineJobSchema = z.object({ documentId: z.uuid() });
export type PipelineJob = z.infer<typeof pipelineJobSchema>;

// 잡 재시도 정책, ARCHITECTURE 4절
const JOB_ATTEMPTS = 3;
const BACKOFF_DELAY_MS = 1000;
// 실패 잡은 점검용으로 최근 것만 보관
const KEEP_FAILED_JOBS = 1000;

// 단계 잡 등록, 잡 ID는 {documentId}_{step}이라 대기 중인 같은 잡은 중복 등록되지 않음
@Injectable()
export class PipelineQueueService {
  constructor(@InjectQueue(PIPELINE_QUEUE) private readonly queue: Queue) {}

  async enqueue(documentId: string, step: PipelineStepName): Promise<void> {
    const data: PipelineJob = { documentId };
    await this.queue.add(step, data, {
      jobId: `${documentId}_${step}`,
      attempts: JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: BACKOFF_DELAY_MS },
      // 완료 잡을 남기면 같은 잡 ID 재등록이 무시되어 재처리를 막음
      removeOnComplete: true,
      removeOnFail: KEEP_FAILED_JOBS,
    });
  }

  // 보관 중인 실패 잡이 같은 잡 ID 등록을 막지 않도록 지우고 등록
  async requeue(documentId: string, step: PipelineStepName): Promise<void> {
    const job = await this.queue.getJob(`${documentId}_${step}`);
    if (job !== undefined && (await job.isFailed())) await job.remove();
    await this.enqueue(documentId, step);
  }
}
