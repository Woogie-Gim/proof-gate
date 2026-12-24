import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { Prisma } from '../generated/prisma/client';
import type { PipelineStepName } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { auditSummary } from './audit-summary';
import { contentKey, type StepModel } from './content-key';
import { decideStep } from './step-policy';

export type { StepModel } from './content-key';

export interface StepTarget {
  documentId: string;
  fileHash: string;
}

export interface StepOutcome<T> {
  result: T;
  reused: boolean;
}

// 같은 단계가 다른 워커에서 실행 중, 큐 재시도로 나중에 다시 확인
export class StepBusyError extends Error {}

// 행 선점 경합이 반복될 때 다시 읽는 횟수 상한
const MAX_CLAIM_ROUNDS = 3;

// pipeline_steps 멱등 키로 단계를 한 번만 실행하고 결과를 재사용, 재시도는 같은 행 갱신
@Injectable()
export class StepRunnerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async run<S extends z.ZodType<Prisma.InputJsonValue>>(
    target: StepTarget,
    step: PipelineStepName,
    resultSchema: S,
    execute: () => Promise<z.output<S>>,
    model?: StepModel,
  ): Promise<StepOutcome<z.output<S>>> {
    const contentHash = contentKey(step, target.fileHash, model);
    const where: Prisma.PipelineStepWhereUniqueInput = contentHash !== null
      ? { contentHash_step: { contentHash, step } }
      : { documentId_step: { documentId: target.documentId, step } };
    // 감사 로그 input_hash는 단계와 무관하게 file_hash, 모델 단계는 모델과 프롬프트 버전
    const auditBase = { documentId: target.documentId, inputHash: target.fileHash, ...(model === undefined ? {} : { model: model.model, promptVersion: model.promptVersion }) };

    for (let round = 0; round < MAX_CLAIM_ROUNDS; round++) {
      const existing = await this.prisma.pipelineStep.findUnique({ where });
      const decision = decideStep(existing, new Date());

      if (existing !== null && decision === 'reuse') {
        const result = resultSchema.parse(existing.result);
        await this.audit.log({ ...auditBase, action: 'STEP_REUSED', result: { step, stepId: existing.id, sourceDocumentId: existing.documentId } });
        return { result, reused: true };
      }
      if (decision === 'busy') {
        throw new StepBusyError(`${step} 실행 중 (document ${target.documentId})`);
      }

      const claimed = existing !== null && decision === 'retry'
        ? await this.claimForRetry(existing.id, existing.status, existing.startedAt)
        : await this.claimByInsert(target, step, contentHash);
      if (claimed === null) {
        continue;
      }
      return this.execute(claimed, step, resultSchema, execute, auditBase);
    }
    throw new StepBusyError(`${step} 단계 행 선점 경합 (document ${target.documentId})`);
  }

  // 읽은 상태 그대로일 때만 갱신하는 낙관적 잠금, 다른 워커가 먼저 잡았으면 null
  private async claimForRetry(id: string, status: Prisma.PipelineStepWhereInput['status'], startedAt: Date) {
    const { count } = await this.prisma.pipelineStep.updateMany({
      where: { id, status, startedAt },
      data: { status: 'RUNNING', attempts: { increment: 1 }, startedAt: new Date(), finishedAt: null, error: null },
    });
    return count === 1 ? this.prisma.pipelineStep.findUniqueOrThrow({ where: { id } }) : null;
  }

  // 동시 insert로 유니크 위반이 나면 null을 돌려 다시 읽게 함
  private async claimByInsert(target: StepTarget, step: PipelineStepName, contentHash: string | null) {
    try {
      return await this.prisma.pipelineStep.create({
        data: { documentId: target.documentId, step, contentHash },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return null;
      }
      throw error;
    }
  }

  private async execute<S extends z.ZodType<Prisma.InputJsonValue>>(
    row: { id: string; attempts: number },
    step: PipelineStepName,
    resultSchema: S,
    execute: () => Promise<z.output<S>>,
    auditBase: { documentId: string; inputHash: string; model?: string; promptVersion?: string },
  ): Promise<StepOutcome<z.output<S>>> {
    await this.audit.log({ ...auditBase, action: 'STEP_STARTED', result: { step, stepId: row.id, attempts: row.attempts } });
    try {
      const result = resultSchema.parse(await execute());
      await this.prisma.pipelineStep.update({
        where: { id: row.id },
        data: { status: 'SUCCEEDED', result, finishedAt: new Date() },
      });
      await this.audit.log({ ...auditBase, action: 'STEP_SUCCEEDED', result: { step, stepId: row.id, attempts: row.attempts, summary: auditSummary(step, result) } });
      return { result, reused: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.prisma.pipelineStep.update({
        where: { id: row.id },
        data: { status: 'FAILED', error: message, finishedAt: new Date() },
      });
      await this.audit.log({ ...auditBase, action: 'STEP_FAILED', result: { step, stepId: row.id, attempts: row.attempts, error: message } });
      throw error;
    }
  }
}
