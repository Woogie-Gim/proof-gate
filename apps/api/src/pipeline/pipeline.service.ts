import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  billItemSchema,
  documentSchemas,
  type DocumentType,
  documentTypeSchema,
  type ExtractedDocument,
  extractedDocumentSchema,
} from '@proofgate/schema';
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { Env } from '../config/env';
import { computeConfidence } from '../confidence/field-confidence';
import { capsNotBelow, type ConfidenceConfig } from '../confidence/confidence-config';
import { CONFIDENCE_CONFIG, CONFIDENCE_PRESET_JUDGE } from '../confidence/confidence.module';
import { type QualityInput, qualityInputOf, type ResolvedContinuous, resolveContinuous } from '../confidence/continuous-confidence';
import { type FieldJudgment, type JudgeSettings, selectJudgeTargets } from '../confidence/judge-signal';
import { sniffMimeType } from '../documents/mime';
import type { Document } from '../generated/prisma/client';
import type { DocumentStatus, PipelineStepName } from '../generated/prisma/enums';
import { BudgetExceededError } from '../llm/budget-guard';
import { UnsupportedInputError } from '../llm/image-input';
import { callValidated } from '../llm/llm-call';
import { LLM_PROVIDER, type LlmInput, type LlmProvider } from '../llm/llm.types';
import { judgeOutputSchema } from '../llm/prompts/judge.v1';
import { ClaimPostingService } from '../posting/claim-posting.service';
import { PostingTriggerService } from '../posting/posting-trigger.service';
import { PrismaService } from '../prisma/prisma.service';
import { measureImageQuality, qualityResultSchema } from '../quality/measure-image';
import { QUALITY_CONFIG } from '../quality/quality.module';
import { type QualityConfig, unknownQualityScore } from '../quality/quality-score';
import { PipelineQueueService } from '../queue/pipeline-queue.service';
import { applyCorrections, correctionsSchema } from '../review/corrections';
import { buildReviewSnapshot, type ReviewSnapshot } from '../review/review-snapshot';
import { classifyOutcome } from '../routing/classify-outcome';
import { decideRoute } from '../routing/decide-route';
import { REQUIRED_TYPES } from '../rules/r02-required-documents';
import { checksForDocument, evaluateClaim, violationsOf } from '../rules/rule-engine';
import { ruleConfigFrom, validationData } from '../rules/rule-config';
import { RULE_IDS, type RuleDocument } from '../rules/rule-types';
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

// 판정 결과, value는 필드 값 그대로(문자열, 금액, 항목 배열) 또는 null
const judgmentSchema = z.object({
  field: z.string(),
  ok: z.boolean(),
  value: z.union([z.string(), z.number(), z.array(billItemSchema), z.null()]),
  attempts: z.int(),
});

export const judgeResultSchema = z.object({ judgments: z.array(judgmentSchema) });

const evidenceSchema = z.object({
  documentId: z.string(),
  claimId: z.string().optional(),
  type: documentTypeSchema.nullable(),
  field: z.string(),
  value: z.union([z.string(), z.number(), z.null()]),
});

const ruleCheckSchema = z.object({
  ruleId: z.enum(RULE_IDS),
  applicable: z.boolean(),
  passed: z.boolean(),
  code: z.string().nullable(),
  evidence: z.array(evidenceSchema),
  targets: z.array(z.string()),
  detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())])),
});

export const validateResultSchema = z.object({
  violations: z.array(z.string()),
  checks: z.array(ruleCheckSchema),
  // 규칙에 쓴 이 문서의 값, 검수 수정 후 재판정에 사용. 2026-12-24 이전 행에는 없음
  fields: extractedDocumentSchema.nullable().optional(),
});

export const routeResultSchema = z.object({
  route: z.enum(['AUTO_APPROVED', 'NEEDS_REVIEW']),
  reasons: z.array(z.string()),
  documentConfidence: z.number(),
  threshold: z.number(),
  // 결합 근거, 2026-12-20 이전 행에는 없음
  quality: z.object({ score: z.number(), grade: z.string(), known: z.boolean() }).optional(),
  formatViolations: z.array(z.string()).optional(),
  confidenceVersion: z.string().optional(),
});

type ExtractRun = z.infer<typeof extractRunSchema>;
type ExtractResult = z.infer<typeof extractResultSchema>;

// 규칙과 분기에 쓰는 추출 결과, EXTRACT, JUDGE, QUALITY 결과를 결합한 값 (SPEC 7.5)
type ResolvedResult = ResolvedContinuous & { schemaInvalid: boolean };

// 분기 전 상태 순서, advance는 이 순서에서 앞 상태일 때만 갱신
const PROGRESS: readonly DocumentStatus[] = ['UPLOADED', 'MASKED', 'CLASSIFIED', 'EXTRACTED', 'VALIDATED'];

// 비용 상한 차단은 다시 시도해도 같으므로 BullMQ 재시도 없이 실패
function unrecoverableIfBudget(error: unknown): unknown {
  return error instanceof BudgetExceededError ? new UnrecoverableError(error.message) : error;
}

const thresholdSettingSchema = z.number().min(0).max(1);
export const CONFIDENCE_THRESHOLD_KEY = 'confidence_threshold';

// 업로드부터 분기와 전기까지 단계 실행, SPEC 7.1
@Injectable()
export class PipelineService {
  private readonly logger = new Logger(PipelineService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly runner: StepRunnerService,
    private readonly queue: PipelineQueueService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
    @Inject(LLM_PROVIDER) private readonly llm: LlmProvider,
    @Inject(QUALITY_CONFIG) private readonly quality: QualityConfig,
    @Inject(CONFIDENCE_CONFIG) private readonly confidence: ConfidenceConfig,
    @Inject(CONFIDENCE_PRESET_JUDGE) private readonly presetJudge: boolean,
    private readonly posting: ClaimPostingService,
    private readonly postingTrigger: PostingTriggerService,
  ) {}

  async handle(step: PipelineStepName, documentId: string): Promise<void> {
    const doc = await this.prisma.document.findUniqueOrThrow({ where: { id: documentId } });
    switch (step) {
      case 'MASK':
        return this.mask(doc);
      case 'QUALITY':
        throw new Error('QUALITY는 MASK 잡 안에서 실행, 별도 잡 없음');
      case 'CLASSIFY':
        return this.classify(doc);
      case 'EXTRACT':
        return this.extract(doc);
      case 'VALIDATE':
        return this.validate(doc);
      case 'ROUTE':
        return this.route(doc);
      case 'POST':
        return this.posting.post(doc);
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
    await this.measureQuality(doc, result.maskedS3Key);
    await this.queue.enqueue(doc.id, 'CLASSIFY');
  }

  // 마스킹본 이미지 품질, 같은 파일과 품질 버전이면 재사용 (SPEC 7.10)
  private async measureQuality(doc: Document, maskedS3Key: string): Promise<void> {
    await this.runner.run(
      this.target(doc),
      'QUALITY',
      qualityResultSchema,
      async () => measureImageQuality(await this.storage.get(maskedS3Key), this.quality),
      this.qualityStepModel(),
    );
  }

  private qualityStepModel(): StepModel {
    return { model: 'quality', promptVersion: this.quality.version };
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
    const { result: extracted } = await this.runner.run(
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
    await this.judge(doc, type, extracted);
    await this.advance(doc, 'EXTRACTED');
    await this.enqueueValidateIfReady(doc.claimId);
  }

  // 두 회차가 어긋난 필드만 대형 모델로 다시 읽음, 대상이 없거나 판정이 꺼져 있으면 호출하지 않음 (SPEC 7.5)
  private async judge(doc: Document, type: DocumentType, extracted: ExtractResult): Promise<void> {
    const [run1, run2] = extracted.runs.map((run) => (run.ok ? run.fields : null));
    const targets = selectJudgeTargets(type, run1 ?? null, run2 ?? null);
    if (!this.judgeSettings().enabled || targets.length === 0) {
      return;
    }
    await this.runner.run(
      this.target(doc),
      'JUDGE',
      judgeResultSchema,
      async () => {
        const input = await this.llmInput(doc);
        const judgments: z.infer<typeof judgmentSchema>[] = [];
        for (const field of targets) {
          const candidates = [run1, run2].map((run) => (run as Record<string, unknown> | null | undefined)?.[field] ?? null);
          const output = await callValidated(
            (context) => this.llm.judgeField(input, type, field, { ...context, documentId: doc.id, candidates }),
            judgeOutputSchema(type, field),
          ).catch((error: unknown) => {
            throw unrecoverableIfBudget(error);
          });
          const value = output.ok ? judgmentSchema.shape.value.parse(output.value.value) : null;
          judgments.push({ field, ok: output.ok, value, attempts: output.attempts });
        }
        return { judgments };
      },
      this.judgeStepModel(doc.fileHash),
    );
  }

  // 상태 커밋 뒤 호출, claim에 EXTRACTED 전 문서가 없으면 유형이 정해진 문서 전체의 VALIDATE 등록
  private async enqueueValidateIfReady(claimId: string): Promise<void> {
    const siblings = await this.prisma.document.findMany({ where: { claimId }, select: { id: true, status: true, type: true } });
    for (const id of validationTargets(siblings) ?? []) {
      await this.queue.enqueue(id, 'VALIDATE');
    }
  }

  // claim 문서 추출값과 앞선 claim 문서로 규칙 엔진 판정, 이 문서가 기록 대상인 결과만 저장
  private async validate(doc: Document): Promise<void> {
    await this.runner.run(this.target(doc), 'VALIDATE', validateResultSchema, async () => {
      const siblings = await this.prisma.document.findMany({ where: { claimId: doc.claimId }, orderBy: { createdAt: 'asc' } });
      const documents = await Promise.all(siblings.map((sibling) => this.ruleDocument(sibling)));
      const checks = checksForDocument(evaluateClaim({ documents, priorDocuments: await this.priorDocuments(doc.claimId, siblings) }, ruleConfigFrom(this.config)), doc.id);

      for (const check of checks) {
        const data = validationData(check);
        await this.prisma.validation.upsert({
          where: { documentId_ruleId: { documentId: doc.id, ruleId: check.ruleId } },
          create: { documentId: doc.id, ruleId: check.ruleId, ...data },
          update: data,
        });
      }
      return { violations: violationsOf(checks), checks, fields: documents.find((item) => item.documentId === doc.id)?.fields ?? null };
    });
    await this.advance(doc, 'VALIDATED');
    await this.queue.enqueue(doc.id, 'ROUTE');
  }

  // 규칙 입력 문서, 검수자가 고친 값이 있으면 반영. 분류 실패 문서는 유형과 값 없이 넣어 R-02가 분류 실패 수를 셈
  private async ruleDocument(doc: Document, requireExtract = true): Promise<RuleDocument> {
    const base = { documentId: doc.id, claimId: doc.claimId, fileHash: doc.fileHash, type: doc.type };
    if (doc.type === null) return { ...base, fields: null };
    const result = await this.resolvedResultOf(doc.fileHash, requireExtract);
    const task = await this.prisma.reviewTask.findFirst({ where: { documentId: doc.id }, orderBy: { createdAt: 'desc' }, select: { corrections: true } });
    return { ...base, fields: applyCorrections(doc.type, result?.fields ?? null, correctionsSchema.parse(task?.corrections ?? [])) };
  }

  // R-03 비교 대상, 이 claim보다 먼저 만들어진 claim의 같은 파일 문서와 핵심 키 유형 문서
  private async priorDocuments(claimId: string, siblings: readonly Document[]): Promise<RuleDocument[]> {
    const claim = await this.prisma.claim.findUniqueOrThrow({ where: { id: claimId } });
    const priors = await this.prisma.document.findMany({
      where: {
        claim: { createdAt: { lt: claim.createdAt } },
        OR: [{ fileHash: { in: siblings.map((sibling) => sibling.fileHash) } }, { type: { in: [...REQUIRED_TYPES] } }],
      },
      orderBy: { createdAt: 'asc' },
    });
    return Promise.all(priors.map((prior) => this.ruleDocument(prior, false)));
  }

  // 위반, 스키마 위반, null, 신뢰도로 분기하고 검수 대상이면 검수 작업 생성
  private async route(doc: Document): Promise<void> {
    const { result } = await this.runner.run(this.target(doc), 'ROUTE', routeResultSchema, async () => {
      const extract = await this.resolvedResultOf(doc.fileHash, true);
      if (extract === null) {
        throw new Error(`EXTRACT 미완료: ${doc.fileHash}`);
      }
      const validation = await this.documentStepResult(doc.id, 'VALIDATE', validateResultSchema);
      const threshold = await this.confidenceThreshold();
      const uncapped = capsNotBelow(this.confidence, threshold);
      if (uncapped.length > 0) {
        this.logger.warn(`불량 이미지 채택 상한이 임계값 ${threshold} 이상인 필드군: ${uncapped.join(', ')} (SPEC 7.5)`);
      }
      const decision = decideRoute({
        violations: validation.violations,
        schemaInvalid: extract.schemaInvalid,
        hasNullField: extract.nullFields.length > 0,
        documentConfidence: extract.documentConfidence,
        threshold,
      });
      if (decision.route === 'NEEDS_REVIEW') {
        await this.ensureReviewTask(
          doc.id,
          decision.reasons,
          buildReviewSnapshot(extract, { threshold, confidenceVersion: this.confidence.version, ...this.stepModel('EXTRACT') }),
        );
      }
      return {
        ...decision,
        documentConfidence: extract.documentConfidence,
        threshold,
        quality: extract.quality,
        formatViolations: extract.formatViolations.map((violation) => violation.field),
        confidenceVersion: this.confidence.version,
      };
    });
    await this.advance(doc, result.route);
    if (result.route === 'AUTO_APPROVED') await this.postingTrigger.enqueueIfReady(doc.claimId);
  }

  // 문서당 검수 작업 1건, 재실행해도 새로 만들지 않음
  private async ensureReviewTask(documentId: string, reasons: string[], snapshot?: ReviewSnapshot): Promise<void> {
    const existing = await this.prisma.reviewTask.findFirst({ where: { documentId } });
    if (existing === null) {
      await this.prisma.reviewTask.create({ data: { documentId, reasons, priority: 0, ...(snapshot === undefined ? {} : { snapshot }) } });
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

  // 판정 단계 키는 같은 내용의 EXTRACT 키에 대형 모델과 판정 프롬프트 버전을 더함 (SPEC 7.2)
  private judgeStepModel(fileHash: string): StepModel {
    const upstreamKey = contentKey('EXTRACT', fileHash, this.stepModel('EXTRACT'));
    if (upstreamKey === null) {
      throw new Error('EXTRACT 키 계산 실패');
    }
    return { model: this.llm.judgeModel, promptVersion: this.llm.promptVersions.judge, upstreamKey };
  }

  // 판정은 JUDGE_ENABLED와 신뢰도 구성(A는 끔)이 모두 켜졌을 때만 (SPEC 7.5)
  private judgeSettings(): JudgeSettings {
    return {
      enabled: this.config.get('JUDGE_ENABLED', { infer: true }) && this.presetJudge,
      adoptedConfidence: this.config.get('JUDGE_ADOPTED_CONFIDENCE', { infer: true }),
    };
  }

  // EXTRACT 결과에 판정 결과를 결합, required면 EXTRACT와 필요한 JUDGE가 끝나 있어야 함
  // 앞선 claim 문서(required false)는 판정 전이면 판정 없음(0.5, 1회차 값)으로 봄
  private async resolvedResultOf(fileHash: string, required: boolean): Promise<ResolvedResult | null> {
    const extract = required ? await this.extractResultOf(fileHash) : await this.extractResultIfDone(fileHash);
    if (extract === null) {
      return null;
    }
    const [run1, run2] = extract.runs.map((run) => (run.ok ? run.fields : null));
    const settings = this.judgeSettings();
    const needsJudge = settings.enabled && selectJudgeTargets(extract.type, run1 ?? null, run2 ?? null).length > 0;
    const judgments = needsJudge ? await this.judgmentsOf(fileHash, required) : [];
    const quality = await this.qualityOf(fileHash);
    return { ...resolveContinuous(extract.type, run1 ?? null, run2 ?? null, judgments, settings, quality, this.confidence), schemaInvalid: extract.schemaInvalid };
  }

  // 같은 파일의 QUALITY 결과, 없거나 실패면 품질 미상 (SPEC 7.10)
  private async qualityOf(fileHash: string): Promise<QualityInput> {
    const contentHash = contentKey('QUALITY', fileHash, this.qualityStepModel());
    const row = contentHash === null ? null : await this.prisma.pipelineStep.findUnique({ where: { contentHash_step: { contentHash, step: 'QUALITY' } } });
    const result = row?.status === 'SUCCEEDED' ? qualityResultSchema.parse(row.result) : null;
    return qualityInputOf(result, unknownQualityScore(this.quality));
  }

  private async judgmentsOf(fileHash: string, required: boolean): Promise<FieldJudgment[]> {
    const contentHash = contentKey('JUDGE', fileHash, this.judgeStepModel(fileHash));
    if (contentHash === null) {
      throw new Error('JUDGE 키 계산 실패');
    }
    const row = await this.prisma.pipelineStep.findUnique({ where: { contentHash_step: { contentHash, step: 'JUDGE' } } });
    if (row?.status !== 'SUCCEEDED') {
      if (required) {
        throw new Error(`JUDGE 미완료: ${fileHash}`);
      }
      return [];
    }
    return judgeResultSchema.parse(row.result).judgments;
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

  // 앞선 claim 문서용, EXTRACT가 끝나지 않았으면 null
  private async extractResultIfDone(fileHash: string): Promise<ExtractResult | null> {
    const contentHash = contentKey('EXTRACT', fileHash, this.stepModel('EXTRACT'));
    if (contentHash === null) return null;
    const row = await this.prisma.pipelineStep.findUnique({ where: { contentHash_step: { contentHash, step: 'EXTRACT' } } });
    return row?.status === 'SUCCEEDED' ? extractResultSchema.parse(row.result) : null;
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
