import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { decideStep } from '../pipeline/step-policy';
import { PrismaService } from '../prisma/prisma.service';
import { PipelineQueueService } from '../queue/pipeline-queue.service';
import { APPROVED_STATUSES, postingDocumentOf } from './posting-policy';
import { PostingTriggerService } from './posting-trigger.service';

const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_LIMIT = 100;

// 승인 뒤 등록이 빠졌거나 전기 중에 멈춘 청구를 찾아 POST 잡을 다시 등록 (SPEC 7.12)
@Injectable()
export class PostingSweeperService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(PostingSweeperService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: PipelineQueueService,
    private readonly trigger: PostingTriggerService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.trigger.enabled) {
      this.logger.log('ERP_MCP_URL 없음, 승인된 청구를 전기하지 않음');
      return;
    }
    this.timer = setInterval(() => void this.sweepSafely(), SWEEP_INTERVAL_MS);
    void this.sweepSafely();
  }

  onApplicationShutdown(): void {
    if (this.timer !== null) clearInterval(this.timer);
  }

  // 등록한 청구 수, 최종 실패(FAILED)와 실행 중인 청구는 제외
  async sweep(now = new Date()): Promise<number> {
    const claims = await this.prisma.claim.findMany({
      where: {
        documents: {
          every: { status: { in: [...APPROVED_STATUSES] } },
          some: { type: 'CLAIM_FORM' },
          none: { pipelineSteps: { some: { step: 'POST', status: 'FAILED' } } },
        },
      },
      select: {
        documents: {
          select: { id: true, type: true, status: true, pipelineSteps: { where: { step: 'POST' }, select: { status: true, startedAt: true } } },
        },
      },
      orderBy: { createdAt: 'asc' },
      take: SWEEP_LIMIT,
    });
    let count = 0;
    for (const { documents } of claims) {
      const target = postingDocumentOf(documents);
      if (target === null || decideStep(target.pipelineSteps[0] ?? null, now) === 'busy') continue;
      await this.queue.requeue(target.id, 'POST');
      count++;
    }
    return count;
  }

  private async sweepSafely(): Promise<void> {
    try {
      const count = await this.sweep();
      if (count > 0) this.logger.log(`전기가 끝나지 않은 청구 ${count}건 등록`);
    } catch (error) {
      this.logger.error(`전기 대상 조회 실패: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
