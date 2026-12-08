import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { z } from 'zod';
import { PipelineStepName } from '../generated/prisma/enums';
import { pipelineJobSchema } from '../queue/pipeline-queue.service';
import { PIPELINE_QUEUE } from '../queue/queue.constants';
import { PipelineService } from './pipeline.service';

const stepNameSchema = z.enum(PipelineStepName);

// 동시에 처리할 잡 수, 단계 멱등 처리로 같은 문서 잡이 겹쳐도 결과 동일
const WORKER_CONCURRENCY = 4;

// 파이프라인 큐 잡 소비, 잡 이름은 단계명이고 데이터는 문서 ID
@Processor(PIPELINE_QUEUE, { concurrency: WORKER_CONCURRENCY })
export class PipelineProcessor extends WorkerHost {
  private readonly logger = new Logger(PipelineProcessor.name);

  constructor(private readonly pipeline: PipelineService) {
    super();
  }

  override async process(job: Job): Promise<void> {
    const step = stepNameSchema.parse(job.name);
    const { documentId } = pipelineJobSchema.parse(job.data);
    await this.pipeline.handle(step, documentId);
  }

  @OnWorkerEvent('ready')
  onReady(): void {
    this.logger.log('Redis 연결, 잡 대기 중');
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(`잡 실패 name=${job?.name ?? 'unknown'} id=${job?.id ?? 'unknown'} attempt=${job?.attemptsMade ?? 0}: ${error.message}`);
  }
}
