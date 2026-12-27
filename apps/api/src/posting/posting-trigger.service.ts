import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { PipelineQueueService } from '../queue/pipeline-queue.service';
import { postingDocumentOf } from './posting-policy';

// 전기 조건을 갖춘 청구의 POST 잡 등록, API와 워커가 함께 사용 (SPEC 7.12)
@Injectable()
export class PostingTriggerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: PipelineQueueService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  get enabled(): boolean {
    return this.config.get('ERP_MCP_URL', { infer: true }) !== undefined;
  }

  // 승인을 커밋한 뒤 호출, 마지막 승인이 전체 승인 상태를 보고 등록
  async enqueueIfReady(claimId: string): Promise<void> {
    if (!this.enabled) return;
    const documents = await this.prisma.document.findMany({ where: { claimId }, select: { id: true, type: true, status: true } });
    const target = postingDocumentOf(documents);
    if (target !== null) await this.queue.enqueue(target.id, 'POST');
  }
}
