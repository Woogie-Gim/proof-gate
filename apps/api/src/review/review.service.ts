import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { AuditService, type ReviewAuditAction } from '../audit/audit.service';
import type { AuthUser } from '../auth/access';
import type { Prisma } from '../generated/prisma/client';
import type { DecisionAction, DocumentStatus, DocumentType, ReviewStatus } from '../generated/prisma/enums';
import { PostingTriggerService } from '../posting/posting-trigger.service';
import { PrismaService } from '../prisma/prisma.service';
import { validationData } from '../rules/rule-config';
import { checksForDocument, violationsOf } from '../rules/rule-engine';
import { ACKNOWLEDGEABLE_RULES, type Acknowledgement, acknowledgedRulesOf, acknowledgementsSchema, violationKeyOf, violationKeySchema } from './acknowledgements';
import { blockingRulesOf, type ClaimEvaluation, ClaimRevalidationService } from './claim-revalidation';
import { type Correction, correctionInputSchema, correctionsSchema, mergeCorrections, parseCorrections } from './corrections';
import type { IncompleteDocument } from './incomplete-documents';
import { type ReviewSnapshot, reviewSnapshotSchema } from './review-snapshot';
import { type RuleResultView, toRuleResult } from './rule-outcome';

const versionSchema = z.int().nonnegative();
const noteSchema = z.string().trim().min(1).max(1000);

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});
export const correctInputSchema = z.strictObject({ version: versionSchema, corrections: z.array(correctionInputSchema).min(1).max(20) });
export const acknowledgeInputSchema = z.strictObject({
  version: versionSchema,
  ruleId: z.enum(ACKNOWLEDGEABLE_RULES),
  // 상세에서 본 위반의 키, 그 뒤 내용이 바뀌었으면 거부
  violationKey: violationKeySchema,
  note: noteSchema,
});
export const approveInputSchema = z.strictObject({ version: versionSchema, note: noteSchema.optional() });
export const rejectInputSchema = z.strictObject({ version: versionSchema, note: noteSchema });

export interface ReviewTaskSummary {
  id: string;
  documentId: string;
  claimId: string;
  documentType: DocumentType | null;
  status: ReviewStatus;
  priority: number;
  reasons: string[];
  documentConfidence: number | null;
  assignedTo: string | null;
  version: number;
  createdAt: Date;
}

export interface ReviewFieldView {
  field: string;
  // 추출값, 수정해도 바뀌지 않음
  value: unknown;
  // 검수자 수정값, 수정하지 않은 필드는 null
  correctedValue: Correction['value'] | null;
  confidence: number;
  source: string;
  belowThreshold: boolean;
  formatViolation: boolean;
}

export interface ReviewRuleView extends RuleResultView {
  // 확인 처리 요청에 보낼 값, 확인 처리할 수 있는 위반이 아니면 null
  violationKey: string | null;
  acknowledged: boolean;
}

export interface ReviewTaskDetail extends ReviewTaskSummary {
  documentStatus: DocumentStatus;
  threshold: number | null;
  fields: ReviewFieldView[];
  corrections: Correction[];
  rules: ReviewRuleView[];
  acknowledgements: Omit<Acknowledgement, 'violationKey'>[];
  // 남아 있으면 승인할 수 없는 위반 규칙
  blockingRules: string[];
  // 같은 청구에서 분류하지 못했거나 값이 빈 문서, 남아 있으면 승인할 수 없음
  incompleteDocuments: IncompleteDocument[];
}

export interface ReviewChangeResult {
  id: string;
  status: ReviewStatus;
  documentStatus: DocumentStatus;
  version: number;
  violatedRules: string[];
  blockingRules: string[];
}

const taskInclude = { document: { include: { validations: { orderBy: { ruleId: 'asc' } } } } } as const satisfies Prisma.ReviewTaskInclude;
type TaskRow = Prisma.ReviewTaskGetPayload<{ include: { document: true } }>;
type TaskWithRules = Prisma.ReviewTaskGetPayload<{ include: typeof taskInclude }>;
type Tx = Prisma.TransactionClient;

const reasonsSchema = z.array(z.string());
// 같은 claim 요청이 잠금을 기다릴 시간과 재판정 시간
const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 15_000 };

function violatedIds(rules: readonly RuleResultView[]): string[] {
  return rules.filter((rule) => rule.outcome === 'VIOLATED').map((rule) => rule.ruleId);
}

function isAcknowledgeable(ruleId: string): boolean {
  return (ACKNOWLEDGEABLE_RULES as readonly string[]).includes(ruleId);
}

function snapshotOf(task: { snapshot: unknown }): ReviewSnapshot | null {
  return task.snapshot === null ? null : reviewSnapshotSchema.parse(task.snapshot);
}

function toSummary(task: TaskRow, snapshot: ReviewSnapshot | null): ReviewTaskSummary {
  return {
    id: task.id,
    documentId: task.documentId,
    claimId: task.document.claimId,
    documentType: task.document.type,
    status: task.status,
    priority: task.priority,
    reasons: reasonsSchema.parse(task.reasons),
    documentConfidence: snapshot?.documentConfidence ?? null,
    assignedTo: task.assignedTo,
    version: task.version,
    createdAt: task.createdAt,
  };
}

function toFields(snapshot: ReviewSnapshot | null, corrections: readonly Correction[]): ReviewFieldView[] {
  if (snapshot === null) return [];
  const values = new Map<string, unknown>(Object.entries(snapshot.fields ?? {}));
  return Object.entries(snapshot.fieldDetails).map(([field, { source, confidence }]) => ({
    field,
    value: values.get(field) ?? null,
    correctedValue: corrections.find((correction) => correction.field === field)?.value ?? null,
    confidence,
    source,
    belowThreshold: confidence < snapshot.threshold,
    formatViolation: snapshot.formatViolations.includes(field),
  }));
}

// 검수 목록, 상세, 필드 수정, 승인, 반려 (SPEC 7.11)
@Injectable()
export class ReviewService {
  private readonly logger = new Logger(ReviewService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly revalidation: ClaimRevalidationService,
    private readonly posting: PostingTriggerService,
  ) {}

  // 미결 작업만, 우선순위가 같으면 오래된 순서
  async list({ limit, offset }: z.infer<typeof listQuerySchema>): Promise<{ total: number; items: ReviewTaskSummary[] }> {
    const where = { status: { not: 'DONE' }, document: { status: 'NEEDS_REVIEW' } } as const satisfies Prisma.ReviewTaskWhereInput;
    const [total, tasks] = await Promise.all([
      this.prisma.reviewTask.count({ where }),
      this.prisma.reviewTask.findMany({
        where,
        include: { document: true },
        orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
        take: limit,
        skip: offset,
      }),
    ]);
    return { total, items: tasks.map((task) => toSummary(task, snapshotOf(task))) };
  }

  async get(id: string, user: AuthUser): Promise<ReviewTaskDetail> {
    const task = await this.load(this.prisma, id);
    const snapshot = snapshotOf(task);
    const corrections = correctionsSchema.parse(task.corrections);
    const evaluation = await this.currentEvaluation(task);
    const checks = evaluation === null ? null : checksForDocument(evaluation.checks, task.documentId);
    const acknowledgements = acknowledgementsSchema.parse(task.acknowledgements);
    // 끝난 문서는 저장된 확인 처리를 그대로 표시
    const acknowledged = checks === null ? acknowledgements.map((item): string => item.ruleId) : acknowledgedRulesOf(checks, acknowledgements);
    const rules = checks === null
      ? task.document.validations.map((row): ReviewRuleView => ({ ...toRuleResult(row), violationKey: null, acknowledged: acknowledged.includes(row.ruleId) }))
      : checks.map((check): ReviewRuleView => ({
        ...toRuleResult({ ruleId: check.ruleId, ...validationData(check) }),
        violationKey: !check.passed && isAcknowledgeable(check.ruleId) ? violationKeyOf(check) : null,
        acknowledged: acknowledged.includes(check.ruleId),
      }));
    await this.record(this.prisma, 'REVIEW_VIEWED', task, user, { version: task.version });
    return {
      ...toSummary(task, snapshot),
      documentStatus: task.document.status,
      threshold: snapshot?.threshold ?? null,
      fields: toFields(snapshot, corrections),
      corrections,
      rules,
      acknowledgements: acknowledgements.map(({ ruleId, note, acknowledgedBy, acknowledgedAt }) => ({ ruleId, note, acknowledgedBy, acknowledgedAt })),
      blockingRules: blockingRulesOf(violatedIds(rules), acknowledged),
      incompleteDocuments: evaluation?.incompleteDocuments ?? [],
    };
  }

  // 검수 대기 문서는 지금 기준으로 판정, 끝난 문서와 판정할 수 없는 청구는 null로 저장된 결과를 쓰게 함
  private async currentEvaluation(task: TaskWithRules): Promise<ClaimEvaluation | null> {
    if (task.document.status !== 'NEEDS_REVIEW') return null;
    try {
      return await this.revalidation.evaluate(this.prisma, task.document.claimId);
    } catch (error) {
      if (error instanceof ConflictException) return null;
      throw error;
    }
  }

  // 추출 원본은 그대로 두고 수정값만 저장한 뒤 claim 규칙을 다시 판정
  async correct(id: string, input: z.infer<typeof correctInputSchema>, user: AuthUser): Promise<ReviewChangeResult> {
    return this.prisma.$transaction(async (tx) => {
      const task = await this.loadOpen(tx, id, input.version);
      if (task.document.type === null) {
        throw new BadRequestException('유형을 분류하지 못한 문서는 수정할 수 없음');
      }
      const incoming = parseCorrections(task.document.type, input.corrections);
      const corrections = mergeCorrections(correctionsSchema.parse(task.corrections), incoming);
      const version = await this.lock(tx, task, { status: 'IN_PROGRESS', corrections, assignedTo: user.id });
      await this.clearAcknowledgements(tx, task.document.claimId);
      const violatedRules = violationsOf(checksForDocument((await this.revalidation.revalidate(tx, task.document.claimId)).checks, task.documentId));
      await tx.decision.create({ data: { documentId: task.documentId, decidedBy: user.id, action: 'CORRECT_FIELD' } });
      await this.record(tx, 'REVIEW_CORRECTED', task, user, {
        fromVersion: task.version,
        version,
        fields: [...new Set(incoming.map((correction) => correction.field))],
        violatedRules,
      });
      return { id, status: 'IN_PROGRESS', documentStatus: task.document.status, version, violatedRules, blockingRules: blockingRulesOf(violatedRules) };
    }, TRANSACTION_OPTIONS);
  }

  // 위반을 사유와 함께 확인 처리, 규칙 결과는 위반으로 남기고 승인만 허용
  async acknowledge(id: string, input: z.infer<typeof acknowledgeInputSchema>, user: AuthUser): Promise<ReviewChangeResult> {
    return this.prisma.$transaction(async (tx) => {
      const task = await this.loadOpen(tx, id, input.version);
      const checks = checksForDocument((await this.revalidation.revalidate(tx, task.document.claimId)).checks, task.documentId);
      const check = checks.find((item) => item.ruleId === input.ruleId);
      if (check === undefined || check.passed) {
        throw new ConflictException({ code: 'RULE_NOT_VIOLATED', message: `지금 위반이 아닌 규칙: ${input.ruleId}` });
      }
      if (violationKeyOf(check) !== input.violationKey) {
        throw new ConflictException({ code: 'VIOLATION_CHANGED', message: '조회한 뒤 위반 내용이 바뀜, 다시 조회 필요' });
      }
      const { ruleId, violationKey, note } = input;
      const acknowledgements: Acknowledgement[] = [
        ...acknowledgementsSchema.parse(task.acknowledgements).filter((item) => item.ruleId !== ruleId),
        { ruleId, violationKey, note, acknowledgedBy: user.id, acknowledgedAt: new Date().toISOString() },
      ];
      const version = await this.lock(tx, task, { status: 'IN_PROGRESS', acknowledgements, assignedTo: user.id });
      await tx.decision.create({ data: { documentId: task.documentId, decidedBy: user.id, action: 'ACKNOWLEDGE_VIOLATION', ruleId, note } });
      await this.record(tx, 'REVIEW_ACKNOWLEDGED', task, user, { ruleId });
      const violatedRules = violationsOf(checks);
      return { id, status: 'IN_PROGRESS', documentStatus: task.document.status, version, violatedRules, blockingRules: blockingRulesOf(violatedRules, acknowledgedRulesOf(checks, acknowledgements)) };
    }, TRANSACTION_OPTIONS);
  }

  async approve(id: string, input: z.infer<typeof approveInputSchema>, user: AuthUser): Promise<ReviewChangeResult> {
    const result = await this.decide(id, input, user, { action: 'APPROVE', to: 'APPROVED', audit: 'REVIEW_APPROVED' });
    await this.requestPosting(id);
    return result;
  }

  // 승인은 이미 커밋됨, 등록에 실패하면 워커가 주기적으로 찾아 다시 등록 (SPEC 7.12)
  private async requestPosting(id: string): Promise<void> {
    try {
      await this.posting.enqueueIfReady((await this.load(this.prisma, id)).document.claimId);
    } catch (error) {
      this.logger.error(`ERP 전기 등록 실패 task=${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  reject(id: string, input: z.infer<typeof rejectInputSchema>, user: AuthUser): Promise<ReviewChangeResult> {
    return this.decide(id, input, user, { action: 'REJECT', to: 'REJECTED', audit: 'REVIEW_REJECTED' });
  }

  // 작업, 문서, 결정, 감사 로그를 한 트랜잭션으로 묶음
  private async decide(
    id: string,
    input: { version: number; note?: string | undefined },
    user: AuthUser,
    decision: { action: DecisionAction; to: 'APPROVED' | 'REJECTED'; audit: ReviewAuditAction },
  ): Promise<ReviewChangeResult> {
    return this.prisma.$transaction(async (tx) => {
      const task = await this.loadOpen(tx, id, input.version);
      const version = await this.lock(tx, task, { status: 'DONE', assignedTo: user.id });
      // 다른 서류의 수정이 반영되도록 승인 시점에 다시 판정, 반려는 규칙과 무관
      const { violatedRules, acknowledgedRules } = decision.action === 'APPROVE'
        ? await this.assertApprovable(tx, task)
        : { violatedRules: violatedIds(task.document.validations.map(toRuleResult)), acknowledgedRules: [] };
      // 검수 대기 문서만 전진, 다른 경로로 상태가 바뀌었으면 전체 롤백
      const { count } = await tx.document.updateMany({ where: { id: task.documentId, status: 'NEEDS_REVIEW' }, data: { status: decision.to } });
      if (count !== 1) {
        throw this.alreadyDecided();
      }
      await tx.decision.create({ data: { documentId: task.documentId, decidedBy: user.id, action: decision.action, note: input.note ?? null } });
      await this.record(tx, decision.audit, task, user, {
        fromVersion: task.version,
        version,
        from: 'NEEDS_REVIEW',
        to: decision.to,
        corrected: correctionsSchema.parse(task.corrections).map((correction) => correction.field),
        violatedRules,
        acknowledgedRules,
        hasNote: input.note !== undefined,
      });
      return { id, status: 'DONE', documentStatus: decision.to, version, violatedRules, blockingRules: blockingRulesOf(violatedRules, acknowledgedRules) };
    }, TRANSACTION_OPTIONS);
  }

  // 불완전한 문서나 막는 위반이 있으면 409, 통과하면 남은 위반과 그중 확인 처리한 규칙 ID
  private async assertApprovable(tx: Tx, task: TaskWithRules): Promise<{ violatedRules: string[]; acknowledgedRules: string[] }> {
    const { checks, incompleteDocuments } = await this.revalidation.revalidate(tx, task.document.claimId);
    if (incompleteDocuments.length > 0) {
      throw new ConflictException({ code: 'INCOMPLETE_DOCUMENTS', message: '분류하지 못했거나 값이 빈 서류가 있어 승인할 수 없음', documents: incompleteDocuments });
    }
    const documentChecks = checksForDocument(checks, task.documentId);
    const violatedRules = violationsOf(documentChecks);
    const acknowledgedRules = acknowledgedRulesOf(documentChecks, acknowledgementsSchema.parse(task.acknowledgements));
    const blockingRules = blockingRulesOf(violatedRules, acknowledgedRules);
    if (blockingRules.length > 0) {
      throw new ConflictException({ code: 'RULE_VIOLATION', message: `규칙 위반이 남아 승인할 수 없음: ${blockingRules.join(', ')}`, rules: blockingRules });
    }
    return { violatedRules, acknowledgedRules };
  }

  // 값이 바뀌면 같은 claim의 미결 작업에서 확인 처리를 모두 지움, 이력은 decisions에 남음
  private async clearAcknowledgements(tx: Tx, claimId: string): Promise<void> {
    await tx.reviewTask.updateMany({ where: { document: { claimId }, status: { not: 'DONE' } }, data: { acknowledgements: [] } });
  }

  private async load(client: Pick<Tx, 'reviewTask'>, id: string): Promise<TaskWithRules> {
    const task = await client.reviewTask.findUnique({ where: { id }, include: taskInclude });
    if (task === null) {
      throw new NotFoundException(`검수 작업 없음: ${id}`);
    }
    return task;
  }

  // claim을 잠근 뒤 다시 읽어 확인
  private async loadOpen(tx: Tx, id: string, version: number): Promise<TaskWithRules> {
    await this.revalidation.lockClaim(tx, (await this.load(tx, id)).document.claimId);
    const task = await this.load(tx, id);
    if (task.status === 'DONE' || task.document.status !== 'NEEDS_REVIEW') {
      throw this.alreadyDecided();
    }
    if (task.version !== version) {
      throw this.versionConflict();
    }
    return task;
  }

  // 읽은 version 그대로일 때만 갱신, 조회 뒤 다른 요청이 먼저 바꿨으면 409
  private async lock(tx: Tx, task: TaskWithRules, data: { status: ReviewStatus; assignedTo: string; corrections?: Correction[]; acknowledgements?: Acknowledgement[] }): Promise<number> {
    const { count } = await tx.reviewTask.updateMany({
      where: { id: task.id, version: task.version, status: { not: 'DONE' } },
      data: { ...data, version: { increment: 1 } },
    });
    if (count !== 1) {
      const current = await this.load(tx, task.id);
      throw current.status === 'DONE' ? this.alreadyDecided() : this.versionConflict();
    }
    return task.version + 1;
  }

  private alreadyDecided(): ConflictException {
    return new ConflictException({ code: 'ALREADY_DECIDED', message: '이미 처리가 끝난 검수 작업' });
  }

  private versionConflict(): ConflictException {
    return new ConflictException({ code: 'VERSION_CONFLICT', message: '다른 검수자가 먼저 변경함, 다시 조회 필요' });
  }

  // 필드 값, 금액, 메모 내용은 넣지 않음
  private record(client: Pick<Tx, 'auditLog'>, action: ReviewAuditAction, task: TaskWithRules, user: AuthUser, result: Prisma.InputJsonObject): Promise<void> {
    const snapshot = snapshotOf(task);
    return this.audit.log(
      {
        actor: user.id,
        action,
        documentId: task.documentId,
        inputHash: task.document.fileHash,
        ...(snapshot === null ? {} : { model: snapshot.model, promptVersion: snapshot.promptVersion }),
        result: { taskId: task.id, ...result },
      },
      client,
    );
  }
}
