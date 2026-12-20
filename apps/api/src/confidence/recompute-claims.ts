import type { ClaimSetLabel, EvalCase, EvalDocument } from '@proofgate/eval';
import type { DocumentType, ExtractedDocument } from '@proofgate/schema';
import { CLASSIFY_FAILED } from '../routing/classify-outcome';
import { decideRoute } from '../routing/decide-route';
import { checksForDocument, evaluateClaim, violationsOf } from '../rules/rule-engine';
import type { RuleConfig, RuleDocument } from '../rules/rule-types';
import type { ConfidenceConfig } from './confidence-config';
import { type QualityInput, type ResolvedContinuous, resolveContinuous } from './continuous-confidence';
import type { FieldJudgment, JudgeSettings } from './judge-signal';

// 저장된 두 회차, 판정, 품질로 VALIDATE와 ROUTE를 다시 계산하는 오프라인 재계산 (SPEC 6.7), 모델과 DB를 쓰지 않음

export interface RecomputeDocument {
  docId: string;
  // 분류 실패면 null
  predictedType: DocumentType | null;
  fileHash: string;
  // 두 회차 채택 가능 값, 스키마 위반 회차는 null. 분류 실패 문서는 빈 배열
  runs: (ExtractedDocument | null)[];
  // 저장된 판정, 판정 대상인데 없으면 판정 없음(0.5)
  judgments: FieldJudgment[];
  quality: QualityInput;
  injected: string[];
}

export interface RecomputeClaim {
  setId: string;
  level: number;
  label: ClaimSetLabel;
  // 같은 단계 안의 업로드 순서, 작은 claim이 R-03의 앞선 claim
  order: number;
  documents: RecomputeDocument[];
}

export interface SignalConfig {
  key: string;
  label: string;
  judge: JudgeSettings;
  confidence: ConfidenceConfig;
}

export interface PreparedDocument {
  docId: string;
  predictedType: DocumentType | null;
  injected: string[];
  classifyFailed: boolean;
  violations: string[];
  resolved: (ResolvedContinuous & { schemaInvalid: boolean }) | null;
}

export interface PreparedClaim {
  setId: string;
  level: number;
  label: ClaimSetLabel;
  documents: PreparedDocument[];
}

function claimId(claim: Pick<RecomputeClaim, 'setId' | 'level'>): string {
  return `${claim.setId}-L${claim.level}`;
}

function documentId(claim: Pick<RecomputeClaim, 'setId' | 'level'>, docId: string): string {
  return `${claimId(claim)}:${docId}`;
}

function resolveDocument(doc: RecomputeDocument, signal: SignalConfig): (ResolvedContinuous & { schemaInvalid: boolean }) | null {
  if (doc.predictedType === null) return null;
  const [run1 = null, run2 = null] = doc.runs;
  const resolved = resolveContinuous(doc.predictedType, run1, run2, doc.judgments, signal.judge, doc.quality, signal.confidence);
  return { ...resolved, schemaInvalid: doc.runs.length < 2 || doc.runs.some((run) => run === null) };
}

// 구성 하나로 문서 결합과 claim 단위 규칙 판정, 규칙 결과는 임계값과 무관하므로 한 번만 계산
export function prepareClaims(claims: readonly RecomputeClaim[], signal: SignalConfig, rules: RuleConfig): PreparedClaim[] {
  const resolvedById = new Map<string, ReturnType<typeof resolveDocument>>();
  const ruleDocsByClaim = new Map<string, RuleDocument[]>();
  for (const claim of claims) {
    const ruleDocs = claim.documents.map((doc): RuleDocument => {
      const resolved = resolveDocument(doc, signal);
      resolvedById.set(documentId(claim, doc.docId), resolved);
      return { documentId: documentId(claim, doc.docId), claimId: claimId(claim), fileHash: doc.fileHash, type: doc.predictedType, fields: resolved?.fields ?? null };
    });
    ruleDocsByClaim.set(claimId(claim), ruleDocs);
  }

  return claims.map((claim) => {
    const priorDocuments = claims
      .filter((other) => other.level === claim.level && other.order < claim.order)
      .flatMap((other) => ruleDocsByClaim.get(claimId(other)) ?? []);
    const checks = evaluateClaim({ documents: ruleDocsByClaim.get(claimId(claim)) ?? [], priorDocuments }, rules);
    return {
      setId: claim.setId,
      level: claim.level,
      label: claim.label,
      documents: claim.documents.map((doc) => {
        const id = documentId(claim, doc.docId);
        return {
          docId: doc.docId,
          predictedType: doc.predictedType,
          injected: doc.injected,
          classifyFailed: doc.predictedType === null,
          violations: violationsOf(checksForDocument(checks, id)),
          resolved: resolvedById.get(id) ?? null,
        };
      }),
    };
  });
}

// 임계값 하나로 문서와 claim 분기, 분류 실패 문서는 CLASSIFY_FAILED로 검수
export function routeAt(prepared: readonly PreparedClaim[], threshold: number): EvalCase[] {
  return prepared.map((claim) => {
    const documents: EvalDocument[] = claim.documents.map((doc) => {
      if (doc.classifyFailed || doc.resolved === null) {
        return { docId: doc.docId, predictedType: doc.predictedType, fields: null, reasons: [CLASSIFY_FAILED], injected: doc.injected };
      }
      const decision = decideRoute({
        violations: doc.violations,
        schemaInvalid: doc.resolved.schemaInvalid,
        hasNullField: doc.resolved.nullFields.length > 0,
        documentConfidence: doc.resolved.documentConfidence,
        threshold,
      });
      return { docId: doc.docId, predictedType: doc.predictedType, fields: doc.resolved.fields, reasons: decision.reasons, injected: doc.injected };
    });
    const route = documents.some((doc) => doc.reasons.length > 0) ? 'NEEDS_REVIEW' : 'AUTO_APPROVED';
    return { setId: claim.setId, level: claim.level, label: claim.label, route, documents };
  });
}

// 곡선 격자에 더할 임계값, 문서 신뢰도 값 바로 위에서 분기가 바뀜
export function confidenceBreakpoints(prepared: readonly PreparedClaim[]): number[] {
  const values = new Set<number>();
  for (const claim of prepared) for (const doc of claim.documents) if (doc.resolved !== null) values.add(doc.resolved.documentConfidence);
  return [...values].sort((a, b) => a - b);
}
