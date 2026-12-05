import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { PIPELINE_QUEUE } from '../queue/queue.constants';

// 파이프라인 큐 잡 소비, 잡 이름은 단계명
@Processor(PIPELINE_QUEUE)
export class PipelineProcessor extends WorkerHost {
  private readonly logger = new Logger(PipelineProcessor.name);

  override process(job: Job): Promise<void> {
    this.logger.log(`잡 수신 name=${job.name} id=${job.id ?? 'unknown'}`);
    return Promise.resolve();
  }

  @OnWorkerEvent('ready')
  onReady(): void {
    this.logger.log('Redis 연결, 잡 대기 중');
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(`잡 실패 name=${job?.name ?? 'unknown'} id=${job?.id ?? 'unknown'}: ${error.message}`);
  }
}
