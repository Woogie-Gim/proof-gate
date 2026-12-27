import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { extractedDocumentSchema } from '@proofgate/schema';
import { z } from 'zod';
import type { Env } from '../config/env';
import type { Prisma } from '../generated/prisma/client';
import type { DocumentStatus } from '../generated/prisma/enums';
import { REQUIRED_TYPES } from '../rules/r02-required-documents';
import { ruleConfigFrom, validationData } from '../rules/rule-config';
import { checksForDocument, evaluateClaim } from '../rules/rule-engine';
import type { RuleCheck, RuleDocument, RuleId } from '../rules/rule-types';
import { applyCorrections, correctionsSchema } from './corrections';
import { type IncompleteDocument, incompleteDocumentsOf } from './incomplete-documents';

type Tx = Prisma.TransactionClient;

// 확인 처리 없이 승인할 수 있는 규칙, 한도 초과는 사람이 승인하라는 뜻이라 막지 않음 (SPEC 7.11)
const ACCEPTABLE_RULES: readonly string[] = ['R-05' satisfies RuleId];

export function blockingRulesOf(violatedRules: readonly string[], acknowledgedRules: readonly string[] = []): string[] {
  return violatedRules.filter((ruleId) => !ACCEPTABLE_RULES.includes(ruleId) && !acknowledgedRules.includes(ruleId));
}

export interface ClaimEvaluation {
  checks: RuleCheck[];
  incompleteDocuments: IncompleteDocument[];
  // validations를 갱신할 검수 대기 문서
  reviewDocumentIds: string[];
}

const PROCESSING: readonly DocumentStatus[] = ['UPLOADED', 'MASKED', 'CLASSIFIED', 'EXTRACTED', 'VALIDATED'];

const FINAL: readonly DocumentStatus[] = ['AUTO_APPROVED', 'APPROVED', 'REJECTED', 'POSTED'];

// 모든 문서의 결정이 끝났고 하나라도 반려된 청구, 재제출할 수 있어 R-03 비교에서 뺌 (SPEC 4.1)
export function isRejectedClaim(statuses: readonly DocumentStatus[]): boolean {
  return statuses.includes('REJECTED') && statuses.every((status) => FINAL.includes(status));
}

// VALIDATE 결과 중 재판정에 쓰는 값, 이 항목이 없던 때의 행은 undefined
const validatedValuesSchema = z.object({ fields: extractedDocumentSchema.nullable().optional() });
const duplicateDetailSchema = z.object({ duplicateOf: z.array(z.string()) });

// 수정값을 반영한 문서 값에 필요한 관계, ERP 전기와 함께 사용
export const ruleDocumentInclude = {
  pipelineSteps: { where: { step: 'VALIDATE', status: 'SUCCEEDED' }, select: { result: true } },
  reviewTasks: { orderBy: { createdAt: 'desc' }, take: 1, select: { corrections: true } },
} as const satisfies Prisma.DocumentInclude;

const documentInclude = {
  ...ruleDocumentInclude,
  validations: { where: { ruleId: 'R-03', passed: false }, select: { detail: true } },
} as const satisfies Prisma.DocumentInclude;
type DocumentRow = Prisma.DocumentGetPayload<{ include: typeof documentInclude }>;

// 수정값을 반영한 규칙 입력, 판정에 쓴 값이 저장되지 않은 문서는 null
export function toRuleDocument(doc: Prisma.DocumentGetPayload<{ include: typeof ruleDocumentInclude }>): RuleDocument | null {
  const base = { documentId: doc.id, claimId: doc.claimId, fileHash: doc.fileHash, type: doc.type };
  if (doc.type === null) return { ...base, fields: null };
  const step = doc.pipelineSteps[0];
  const fields = step === undefined ? undefined : validatedValuesSchema.parse(step.result).fields;
  if (fields === undefined) return null;
  return { ...base, fields: applyCorrections(doc.type, fields, correctionsSchema.parse(doc.reviewTasks[0]?.corrections ?? [])) };
}

// 검수 수정값을 반영해 claim 규칙을 다시 판정, 규칙은 파이프라인과 같은 엔진 사용
@Injectable()
export class ClaimRevalidationService {
  constructor(private readonly config: ConfigService<Env, true>) {}

  // claim 행을 잠가 같은 claim의 수정과 결정을 한 번에 하나씩 처리
  async lockClaim(tx: Tx, claimId: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM claims WHERE id = ${claimId}::uuid FOR UPDATE`;
  }

  // 다시 판정하고 검수 대기 문서의 validations를 갱신, 이미 결정된 문서의 기록은 그대로 둠
  async revalidate(tx: Tx, claimId: string): Promise<ClaimEvaluation> {
    const evaluation = await this.evaluate(tx, claimId);
    for (const documentId of evaluation.reviewDocumentIds) {
      for (const check of checksForDocument(evaluation.checks, documentId)) {
        const data = validationData(check);
        await tx.validation.upsert({
          where: { documentId_ruleId: { documentId, ruleId: check.ruleId } },
          create: { documentId, ruleId: check.ruleId, ...data },
          update: data,
        });
      }
    }
    return evaluation;
  }

  // 수정값을 반영해 claim 전 문서를 판정, 저장하지 않음
  async evaluate(tx: Pick<Tx, 'claim' | 'document'>, claimId: string): Promise<ClaimEvaluation> {
    const claim = await tx.claim.findUniqueOrThrow({ where: { id: claimId } });
    const rows = await tx.document.findMany({ where: { claimId }, include: documentInclude, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    if (rows.some((row) => PROCESSING.includes(row.status))) {
      throw new ConflictException({ code: 'CLAIM_IN_PROGRESS', message: '같은 청구의 다른 서류가 아직 처리 중' });
    }
    const documents = rows.flatMap((row) => toRuleDocument(row) ?? []);
    if (documents.length !== rows.length) {
      throw this.unavailable();
    }

    const priorCandidates = await tx.document.findMany({
      where: {
        claim: { createdAt: { lt: claim.createdAt } },
        OR: [{ fileHash: { in: rows.map((row) => row.fileHash) } }, { type: { in: [...REQUIRED_TYPES] } }],
      },
      include: { ...documentInclude, claim: { select: { documents: { select: { status: true } } } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const priorRows = priorCandidates.filter((row) => !isRejectedClaim(row.claim.documents.map((doc) => doc.status)));
    const unreadable = new Set<string>();
    const priorDocuments = priorRows.map((row): RuleDocument => {
      const doc = toRuleDocument(row);
      if (doc !== null) return doc;
      unreadable.add(row.claimId);
      return { documentId: row.id, claimId: row.claimId, fileHash: row.fileHash, type: row.type, fields: null };
    });

    const checks = evaluateClaim({ documents, priorDocuments }, ruleConfigFrom(this.config));
    this.assertDuplicateComparable(rows, checks, unreadable);
    return {
      checks,
      incompleteDocuments: incompleteDocumentsOf(documents),
      reviewDocumentIds: rows.filter((row) => row.status === 'NEEDS_REVIEW').map((row) => row.id),
    };
  }

  // 앞선 claim 값을 읽지 못해 기존 R-03 위반이 사라져 보이면 통과로 바꾸지 않음
  private assertDuplicateComparable(rows: readonly DocumentRow[], checks: readonly RuleCheck[], unreadable: ReadonlySet<string>): void {
    if (checks.some((check) => check.ruleId === 'R-03' && !check.passed)) return;
    const recorded = rows.flatMap((row) => row.validations.flatMap((validation) => duplicateDetailSchema.safeParse(validation.detail).data?.duplicateOf ?? []));
    if (recorded.some((claimId) => unreadable.has(claimId))) {
      throw this.unavailable();
    }
  }

  private unavailable(): ConflictException {
    return new ConflictException({ code: 'REVALIDATION_UNAVAILABLE', message: '규칙을 다시 판정할 값이 저장되지 않은 청구, 서류를 다시 처리해야 함' });
  }
}
