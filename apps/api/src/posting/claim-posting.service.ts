import { Injectable, Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { Document } from '../generated/prisma/client';
import { StepRunnerService } from '../pipeline/step-runner.service';
import { PrismaService } from '../prisma/prisma.service';
import { ruleDocumentInclude, toRuleDocument } from '../review/claim-revalidation';
import { ErpClient, PostingError } from './erp-client';
import { PostingTriggerService } from './posting-trigger.service';
import { APPROVED_STATUSES, buildPostEntry, postingDocumentOf, postingKeyOf } from './posting-policy';

export const postResultSchema = z.object({
  claimId: z.uuid(),
  idempotencyKey: z.string(),
  entryId: z.uuid(),
  duplicate: z.boolean(),
});

// POST 단계, 승인된 청구를 ERP에 한 번 전기하고 문서를 POSTED로 옮김 (SPEC 7.12)
@Injectable()
export class ClaimPostingService {
  private readonly logger = new Logger(ClaimPostingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly runner: StepRunnerService,
    private readonly audit: AuditService,
    private readonly erp: ErpClient,
    private readonly trigger: PostingTriggerService,
  ) {}

  async post(doc: Document): Promise<void> {
    const { claimId } = doc;
    if (!this.trigger.enabled) {
      this.logger.warn(`ERP_MCP_URL 없음, 전기하지 않음: ${claimId}`);
      return;
    }
    const documents = await this.prisma.document.findMany({ where: { claimId }, include: ruleDocumentInclude, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    if (postingDocumentOf(documents)?.id !== doc.id) {
      this.logger.warn(`전기 조건이 아닌 청구: ${claimId}`);
      return;
    }

    const idempotencyKey = postingKeyOf(claimId);
    const { result } = await this.runner.run({ documentId: doc.id, fileHash: doc.fileHash }, 'POST', postResultSchema, async () => {
      try {
        const entry = buildPostEntry(claimId, documents.map((item) => toRuleDocument(item)?.fields ?? null));
        if (entry === null) throw new PostingError('POST_VALUES_UNAVAILABLE');
        const { entryId, duplicate } = await this.erp.postEntry(entry);
        return { claimId, idempotencyKey, entryId, duplicate };
      } catch (error) {
        // 다시 보내도 같은 결과인 오류는 큐 재시도 없이 실패
        throw error instanceof PostingError && !error.retryable ? new UnrecoverableError(error.code) : error;
      }
    });
    if (result.idempotencyKey !== idempotencyKey) {
      throw new UnrecoverableError('POST 결과의 멱등 키가 청구와 다름');
    }
    await this.markPosted(claimId);
  }

  // claim을 잠그고 승인된 문서를 한 번에 POSTED로 전진, 이미 옮긴 문서는 그대로
  private async markPosted(claimId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM claims WHERE id = ${claimId}::uuid FOR UPDATE`;
      const documents = await tx.document.findMany({ where: { claimId, status: { in: [...APPROVED_STATUSES] } } });
      await tx.document.updateMany({ where: { id: { in: documents.map((doc) => doc.id) }, status: { in: [...APPROVED_STATUSES] } }, data: { status: 'POSTED' } });
      for (const doc of documents) {
        await this.audit.log({ action: 'STATUS_CHANGED', documentId: doc.id, inputHash: doc.fileHash, result: { from: doc.status, to: 'POSTED' } }, tx);
      }
    });
  }
}
