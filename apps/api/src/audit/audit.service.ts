import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

// 파이프라인 감사 로그 동작, SPEC 7.2
export type AuditAction = 'STEP_STARTED' | 'STEP_SUCCEEDED' | 'STEP_FAILED' | 'STEP_REUSED' | 'STATUS_CHANGED';

export interface AuditEntry {
  action: AuditAction;
  documentId: string;
  inputHash: string;
  model?: string;
  promptVersion?: string;
  result?: Prisma.InputJsonValue;
}

// 시스템 주체 감사 로그 기록, 사용자 동작 기록은 별도 주체로 남김
@Injectable()
export class AuditService {
  static readonly SYSTEM_ACTOR = 'system';

  constructor(private readonly prisma: PrismaService) {}

  async log(entry: AuditEntry): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actor: AuditService.SYSTEM_ACTOR,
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
