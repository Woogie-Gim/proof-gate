import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

// 파이프라인 감사 로그 동작, SPEC 7.2
export type StepAuditAction = 'STEP_STARTED' | 'STEP_SUCCEEDED' | 'STEP_FAILED' | 'STEP_REUSED' | 'STATUS_CHANGED';
// 검수자 감사 로그 동작, SPEC 7.11
export type ReviewAuditAction = 'REVIEW_VIEWED' | 'REVIEW_CORRECTED' | 'REVIEW_ACKNOWLEDGED' | 'REVIEW_APPROVED' | 'REVIEW_REJECTED';
export type AuditAction = StepAuditAction | ReviewAuditAction;

export interface AuditEntry {
  // 사용자 id, 비우면 system
  actor?: string;
  action: AuditAction;
  documentId: string;
  inputHash: string;
  model?: string;
  promptVersion?: string;
  result?: Prisma.InputJsonValue;
}

// 감사 로그 기록, 업무 변경과 함께 커밋할 때는 트랜잭션 클라이언트를 넘김
@Injectable()
export class AuditService {
  static readonly SYSTEM_ACTOR = 'system';

  constructor(private readonly prisma: PrismaService) {}

  async log(entry: AuditEntry, client: Pick<Prisma.TransactionClient, 'auditLog'> = this.prisma): Promise<void> {
    await client.auditLog.create({
      data: {
        actor: entry.actor ?? AuditService.SYSTEM_ACTOR,
        action: entry.action,
        documentId: entry.documentId,
        inputHash: entry.inputHash,
        model: entry.model ?? null,
        promptVersion: entry.promptVersion ?? null,
        ...(entry.result === undefined ? {} : { result: entry.result }),
      },
    });
  }
}
