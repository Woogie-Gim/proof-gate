import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type ClaimForm,
  documentSchemas,
  documentTypeSchema,
  type ExtractedDocument,
  extractedDocumentSchema,
  type ItemizedBill,
} from '@proofgate/schema';
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { Env } from '../config/env';
import { computeConfidence } from '../confidence/field-confidence';
import { sniffMimeType } from '../documents/mime';
import type { Document } from '../generated/prisma/client';
import type { DocumentStatus, PipelineStepName } from '../generated/prisma/enums';
import { BudgetExceededError } from '../llm/budget-guard';
import { UnsupportedInputError } from '../llm/image-input';
import { callValidated } from '../llm/llm-call';
import { LLM_PROVIDER, type LlmInput, type LlmProvider } from '../llm/llm.types';
import { PrismaService } from '../prisma/prisma.service';
import { PipelineQueueService } from '../queue/pipeline-queue.service';
import { classifyOutcome } from '../routing/classify-outcome';
import { decideRoute } from '../routing/decide-route';
import { checkTotalMatch } from '../rules/r01-total-match';
import { storageKey } from '../storage/storage-key';
import { StorageService } from '../storage/storage.service';
import { validationTargets } from './claim-readiness';
import { contentKey, type StepModel } from './content-key';
import { StepRunnerService, type StepTarget } from './step-runner.service';

// 단계별 저장 결과 스키마, 재사용 시 이 스키마로 다시 검증

const maskResultSchema = z.object({ maskedS3Key: z.string(), mode: z.literal('COPY') });

// 재시도까지 스키마 위반이어도 단계는 성공으로 남겨 재사용하고 분기에서 검수 큐로 보냄
const classifyResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), type: documentTypeSchema, attempts: z.int() }),
  z.object({ ok: z.literal(false), issues: z.string(), attempts: z.int() }),
]);

const extractRunSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), fields: extractedDocumentSchema, attempts: z.int() }),
  z.object({ ok: z.literal(false), issues: z.string(), attempts: z.int() }),
]);

export const extractResultSchema = z.object({
  type: documentTypeSchema,
  runs: z.array(extractRunSchema).length(2),
  // 규칙 판정에 쓰는 값, 1회차 우선이고 두 회차 모두 스키마 위반이면 null
  fields: extractedDocumentSchema.nullable(),
  fieldConfidence: z.record(z.string(), z.number()),
  nullFields: z.array(z.string()),
  documentConfidence: z.number(),
  schemaInvalid: z.boolean(),
});

const ruleCheckSchema = z.object({
  ruleId: z.literal('R-01'),
  applicable: z.boolean(),
  passed: z.boolean(),
  detail: z.object({ itemsSum: z.number().nullable(), claimAmount: z.number().nullable() }),
});

export const validateResultSchema = z.object({ violations: z.array(z.string()), checks: z.array(ruleCheckSchema) });

export const routeResultSchema = z.object({
  route: z.enum(['AUTO_APPROVED', 'NEEDS_REVIEW']),
  reasons: z.array(z.string()),
  documentConfidence: z.number(),
  threshold: z.number(),
});

type ExtractRun = z.infer<typeof extractRunSchema>;
type ExtractResult = z.infer<typeof extractResultSchema>;

// 분기 전 상태 순서, advance는 이 순서에서 앞 상태일 때만 갱신
const PROGRESS: readonly DocumentStatus[] = ['UPLOADED', 'MASKED', 'CLASSIFIED', 'EXTRACTED', 'VALIDATED'];

// 비용 상한 차단은 다시 시도해도 같으므로 BullMQ 재시도 없이 실패
function unrecoverableIfBudget(error: unknown): unknown {
  return error instanceof BudgetExceededError ? new UnrecoverableError(error.message) : error;
}

const thresholdSettingSchema = z.number().min(0).max(1);
export const CONFIDENCE_THRESHOLD_KEY = 'confidence_threshold';

// 업로드부터 분기까지 단계 실행, SPEC 7.1
@Injectable()
export class PipelineService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly runner: StepRunnerService,
    private readonly queue: PipelineQueueService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
    @Inject(LLM_PROVIDER) private readonly llm: LlmProvider,
  ) {}

  async handle(step: PipelineStepName, documentId: string): Promise<void> {
    const doc = await this.prisma.document.findUniqueOrThrow({ where: { id: documentId } });
    switch (step) {
      case 'MASK':
        return this.mask(doc);
      case 'CLASSIFY':
        return this.classify(doc);
      case 'EXTRACT':
        return this.extract(doc);
      case 'VALIDATE':
        return this.validate(doc);
      case 'ROUTE':
        return this.route(doc);
      case 'POST':
        throw new Error('POST 단계 미구현');
    }
  }

  // 합성 서류는 가짜 값이므로 원본을 마스킹본 키로 복사
  private async mask(doc: Document): Promise<void> {
    const { result } = await this.runner.run(this.target(doc), 'MASK', maskResultSchema, async () => {
      const bytes = await this.storage.get(doc.s3Key);
      const key = storageKey('masked', doc.fileHash);
      await this.storage.put(key, bytes, sniffMimeType(bytes) ?? 'application/octet-stream');
      return { maskedS3Key: key, mode: 'COPY' as const };
    });
    await this.advance(doc, 'MASKED', { maskedS3Key: result.maskedS3Key });
    await this.queue.enqueue(doc.id, 'CLASSIFY');
  }

  // 분류 출력이 재시도 후에도 스키마 위반이면 CLASSIFY_FAILED로 검수 큐, claim의 나머지 문서는 계속 진행
  private async classify(doc: Document): Promise<void> {
    const { result } = await this.runner.run(
      this.target(doc),
      'CLASSIFY',
      classifyResultSchema,
      async () => {
        const input = await this.llmInput(doc);
        try {
          const output = await callValidated((context) => this.llm.classify(input, { ...context, documentId: doc.id }), documentTypeSchema);
          return output.ok ? { ok: true as const, type: output.value, attempts: output.attempts } : output;
        } catch (error) {
          // PDF처럼 모델에 보낼 수 없는 입력은 분류 실패로 검수 큐에 보냄
          if (error instanceof UnsupportedInputError) {
            return { ok: false as const, issues: error.message, attempts: 0 };
          }
          throw unrecoverableIfBudget(error);
        }
      },
      this.stepModel('CLASSIFY'),
    );
    const outcome = classifyOutcome(result);
    if (outcome.next === 'NEEDS_REVIEW') {
      await this.ensureReviewTask(doc.id, outcome.reasons);
      await this.advance(doc, 'NEEDS_REVIEW');
      await this.enqueueValidateIfReady(doc.claimId);
      return;
    }
    await this.advance(doc, 'CLASSIFIED', { type: outcome.type });
    await this.queue.enqueue(doc.id, 'EXTRACT');
  }

  // 같은 입력으로 2회 추출, 회차별 extractions 기록, claim 전 문서가 추출되면 VALIDATE 등록
  private async extract(doc: Document): Promise<void> {
    const type = doc.type;
    if (type === null) {
      throw new Error(`분류 전 문서 추출 요청: ${doc.id}`);
    }
    await this.runner.run(
      this.target(doc),
      'EXTRACT',
      extractResultSchema,
      async () => {
        const input = await this.llmInput(doc);
        const runs: ExtractRun[] = [];
        for (const runNo of [1, 2]) {
          const output = await callValidated(
            (context) => this.llm.extract(input, type, runNo, { ...context, documentId: doc.id }),
            documentSchemas[type],
          ).catch((error: unknown) => {
            throw unrecoverableIfBudget(error);
          });
          runs.push(output.ok ? { ok: true, fields: output.value, attempts: output.attempts } : { ok: false, issues: output.issues, attempts: output.attempts });
        }
        const [run1, run2] = runs.map((run) => (run.ok ? run.fields : null));
        const confidence = computeConfidence(type, run1 ?? null, run2 ?? null);

        for (const [index, run] of runs.entries()) {
          const data = {
            fields: run.ok ? run.fields : { schemaInvalid: true, issues: run.issues },
            fieldConfidence: confidence.fieldConfidence,
            model: this.llm.model,
            promptVersion: this.llm.promptVersions.extract,
          };
          await this.prisma.extraction.upsert({
            where: { documentId_runNo: { documentId: doc.id, runNo: index + 1 } },
            create: { documentId: doc.id, runNo: index + 1, ...data },
            update: data,
          });
        }
        return { type, runs, fields: run1 ?? run2 ?? null, ...confidence, schemaInvalid: runs.some((run) => !run.ok) };
      },
      this.stepModel('EXTRACT'),
    );
    await this.advance(doc, 'EXTRACTED');
    await this.enqueueValidateIfReady(doc.claimId);
  }

  // 상태 커밋 뒤 호출, claim에 EXTRACTED 전 문서가 없으면 유형이 정해진 문서 전체의 VALIDATE 등록
  private async enqueueValidateIfReady(claimId: string): Promise<void> {
    const siblings = await this.prisma.document.findMany({ where: { claimId }, select: { id: true, status: true, type: true } });
    for (const id of validationTargets(siblings) ?? []) {
      await this.queue.enqueue(id, 'VALIDATE');
    }
  }

  // claim 문서들의 추출값으로 실행 중인 규칙 판정, R-01은 청구서와 세부내역서에 기록
  private async validate(doc: Document): Promise<void> {
    await this.runner.run(this.target(doc), 'VALIDATE', validateResultSchema, async () => {
      // 분류 실패 문서는 추출 결과가 없으므로 유형이 정해진 문서만으로 판정
      const siblings = await this.prisma.document.findMany({ where: { claimId: doc.claimId, type: { not: null } } });
      const results = await Promise.all(siblings.map((sibling) => this.extractResultOf(sibling.fileHash)));
      const fieldsList = results.map((result) => result.fields);
      const claimForm = fieldsList.find((fields): fields is ClaimForm => fields?.type === 'CLAIM_FORM');
      const bill = fieldsList.find((fields): fields is ItemizedBill => fields?.type === 'ITEMIZED_BILL');

      const own = await this.extractResultOf(doc.fileHash);
      const checks = own.type === 'CLAIM_FORM' || own.type === 'ITEMIZED_BILL' ? [checkTotalMatch(claimForm, bill)] : [];
      for (const check of checks) {
        const data = { passed: check.passed, detail: { applicable: check.applicable, ...check.detail } };
        await this.prisma.validation.upsert({
          where: { documentId_ruleId: { documentId: doc.id, ruleId: check.ruleId } },
          create: { documentId: doc.id, ruleId: check.ruleId, ...data },
          update: data,
        });
      }
      return { violations: checks.filter((check) => check.applicable && !check.passed).map((check) => check.ruleId), checks };
    });
    await this.advance(doc, 'VALIDATED');
    await this.queue.enqueue(doc.id, 'ROUTE');
  }

  // 위반, 스키마 위반, null, 신뢰도로 분기하고 검수 대상이면 검수 작업 생성
  private async route(doc: Document): Promise<void> {
    const { result } = await this.runner.run(this.target(doc), 'ROUTE', routeResultSchema, async () => {
      const extract = await this.extractResultOf(doc.fileHash);
      const validation = await this.documentStepResult(doc.id, 'VALIDATE', validateResultSchema);
      const threshold = await this.confidenceThreshold();
      const decision = decideRoute({
        violations: validation.violations,
        schemaInvalid: extract.schemaInvalid,
        hasNullField: extract.nullFields.length > 0,
        documentConfidence: extract.documentConfidence,
        threshold,
      });
      if (decision.route === 'NEEDS_REVIEW') {
        await this.ensureReviewTask(doc.id, decision.reasons);
      }
      return { ...decision, documentConfidence: extract.documentConfidence, threshold };
    });
    await this.advance(doc, result.route);
  }

  // 문서당 검수 작업 1건, 재실행해도 새로 만들지 않음
  private async ensureReviewTask(documentId: string, reasons: string[]): Promise<void> {
    const existing = await this.prisma.reviewTask.findFirst({ where: { documentId } });
    if (existing === null) {
      await this.prisma.reviewTask.create({ data: { documentId, reasons, priority: 0 } });
    }
  }

  private target(doc: Document): StepTarget {
    return { documentId: doc.id, fileHash: doc.fileHash };
  }

  // 모델 단계의 모델과 단계별 프롬프트 버전, 캐시 키와 감사 로그에 사용
  private stepModel(step: 'CLASSIFY' | 'EXTRACT'): StepModel {
    const promptVersion = step === 'CLASSIFY' ? this.llm.promptVersions.classify : this.llm.promptVersions.extract;
    return { model: this.llm.model, promptVersion };
  }

  // 모델 입력은 마스킹본만 사용
  private async llmInput(doc: Document): Promise<LlmInput> {
    const bytes = await this.storage.get(doc.maskedS3Key ?? storageKey('masked', doc.fileHash));
    return { fileHash: doc.fileHash, bytes, mimeType: sniffMimeType(bytes) ?? 'application/octet-stream' };
  }

  // 같은 내용의 EXTRACT 행을 현재 제공자의 키로 조회
  private async extractResultOf(fileHash: string): Promise<ExtractResult> {
    const contentHash = contentKey('EXTRACT', fileHash, this.stepModel('EXTRACT'));
    if (contentHash === null) {
      throw new Error('EXTRACT 키 계산 실패');
    }
    const row = await this.prisma.pipelineStep.findUniqueOrThrow({ where: { contentHash_step: { contentHash, step: 'EXTRACT' } } });
    if (row.status !== 'SUCCEEDED') {
      throw new Error(`EXTRACT 미완료: ${fileHash}`);
    }
    return extractResultSchema.parse(row.result);
  }

  private async documentStepResult<S extends z.ZodType>(documentId: string, step: PipelineStepName, schema: S): Promise<z.output<S>> {
    const row = await this.prisma.pipelineStep.findUniqueOrThrow({ where: { documentId_step: { documentId, step } } });
    if (row.status !== 'SUCCEEDED') {
      throw new Error(`${step} 미완료: ${documentId}`);
    }
    return schema.parse(row.result);
  }

  // settings 값이 없거나 형식이 틀리면 환경변수 기본값
  private async confidenceThreshold(): Promise<number> {
    const setting = await this.prisma.setting.findUnique({ where: { key: CONFIDENCE_THRESHOLD_KEY } });
    const parsed = thresholdSettingSchema.safeParse(setting?.value);
    return parsed.success ? parsed.data : this.config.get('CONFIDENCE_THRESHOLD_DEFAULT', { infer: true });
  }

  // 앞 상태일 때만 전진, 끝난 문서를 재처리해도 상태가 되돌아가지 않음
  private async advance(doc: Document, to: DocumentStatus, data: { maskedS3Key?: string; type?: ExtractedDocument['type'] } = {}): Promise<void> {
    const index = PROGRESS.indexOf(to);
    const before = index === -1 ? [...PROGRESS] : PROGRESS.slice(0, index);
    const { count } = await this.prisma.document.updateMany({ where: { id: doc.id, status: { in: before } }, data: { status: to, ...data } });
    if (count === 1) {
      await this.audit.log({ action: 'STATUS_CHANGED', documentId: doc.id, inputHash: doc.fileHash, result: { from: doc.status, to } });
    }
  }
}
