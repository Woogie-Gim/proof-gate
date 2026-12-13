import { DOCUMENT_TYPES, type DocumentType } from '@proofgate/schema';
import { RULE_IDS } from '../label-schema.js';
import { compareFields, type FieldMatch } from './field-compare.js';
import { ratio, ratioOf } from './ratio.js';
import type { AutoApproveErrorCase, AutoApproveErrorKind, ClaimStats, EvalCase, EvalMetrics, FieldStats, MisreadField, MisreadFieldStat, RuleStats } from './types.js';

// 정답 라벨과 파이프라인 최종 결과로 SPEC 6.5 지표 계산, 순수 함수

interface ScoredDocument {
  level: number;
  type: DocumentType;
  classified: boolean;
  matches: FieldMatch[];
}

interface ScoredCase {
  evalCase: EvalCase;
  documents: ScoredDocument[];
  misreads: MisreadField[];
}

// 라벨 문서마다 같은 docId의 처리 결과를 찾아 분류와 필드 채점, 결과가 없으면 모두 오답
function scoreCase(evalCase: EvalCase): ScoredCase {
  const documents: ScoredDocument[] = [];
  const misreads: MisreadField[] = [];
  for (const labeled of evalCase.label.documents) {
    const outcome = evalCase.documents.find((doc) => doc.docId === labeled.docId);
    const matches = compareFields(labeled.fields, outcome?.fields ?? null);
    documents.push({ level: evalCase.level, type: labeled.fields.type, classified: outcome?.predictedType === labeled.fields.type, matches });
    for (const match of matches.filter((m) => !m.ok)) {
      misreads.push({ ...match, docId: labeled.docId, injected: outcome?.injected ?? [] });
    }
  }
  return { evalCase, documents, misreads };
}

function fieldStats(documents: readonly ScoredDocument[]): FieldStats {
  const matches = documents.flatMap((doc) => doc.matches);
  return {
    documents: documents.length,
    classification: ratioOf(documents, (doc) => doc.classified),
    accuracy: ratioOf(matches, (match) => match.ok),
    nullRate: ratioOf(matches, (match) => match.isNull),
  };
}

const isViolation = (scored: ScoredCase) => scored.evalCase.label.expected.violations.length > 0;
const isReview = (scored: ScoredCase) => scored.evalCase.route === 'NEEDS_REVIEW';

function errorKinds(scored: ScoredCase): AutoApproveErrorKind[] {
  const kinds: AutoApproveErrorKind[] = [];
  if (isViolation(scored)) kinds.push('MISSED_VIOLATION');
  if (scored.misreads.length > 0) kinds.push('VALUE_MISREAD');
  return kinds;
}

function claimStats(cases: readonly ScoredCase[]): ClaimStats {
  const approved = cases.filter((scored) => !isReview(scored));
  const kindsOf = approved.map(errorKinds);
  const count = (predicate: (kinds: AutoApproveErrorKind[]) => boolean) => kindsOf.filter(predicate).length;
  return {
    claims: cases.length,
    autoProcessing: ratio(approved.length, cases.length),
    errorDetection: ratioOf(cases.filter(isViolation), isReview),
    falsePositive: ratioOf(cases.filter((scored) => !isViolation(scored)), isReview),
    autoApproveError: ratio(count((kinds) => kinds.length > 0), approved.length),
    missedViolation: ratio(count((kinds) => kinds.includes('MISSED_VIOLATION')), approved.length),
    valueMisread: ratio(count((kinds) => kinds.includes('VALUE_MISREAD')), approved.length),
    bothErrors: ratio(count((kinds) => kinds.length === 2), approved.length),
  };
}

function ruleStats(cases: readonly ScoredCase[]): RuleStats[] {
  return RULE_IDS.map((ruleId) => {
    const affected = cases.filter((scored) => scored.evalCase.label.expected.violations.includes(ruleId));
    return {
      ruleId,
      routed: ratioOf(affected, isReview),
      reasonMatched: ratioOf(affected, (scored) => scored.evalCase.documents.some((doc) => doc.reasons.includes(ruleId))),
    };
  });
}

export function computeMetrics(cases: readonly EvalCase[]): EvalMetrics {
  const scored = cases.map(scoreCase);
  const documents = scored.flatMap((s) => s.documents);
  const levels = [...new Set(cases.map((c) => c.level))].sort((a, b) => a - b);

  const autoApproveErrors: AutoApproveErrorCase[] = scored
    .filter((s) => !isReview(s))
    .map((s) => ({ s, kinds: errorKinds(s) }))
    .filter(({ kinds }) => kinds.length > 0)
    .map(({ s, kinds }) => ({
      setId: s.evalCase.setId,
      level: s.evalCase.level,
      scenario: s.evalCase.label.scenario,
      kinds,
      violations: s.evalCase.label.expected.violations,
      misreads: s.misreads,
    }));

  return {
    overall: { fields: fieldStats(documents), claims: claimStats(scored) },
    byLevel: levels.map((level) => ({
      level,
      fields: fieldStats(documents.filter((doc) => doc.level === level)),
      claims: claimStats(scored.filter((s) => s.evalCase.level === level)),
    })),
    byDocumentType: DOCUMENT_TYPES.map((type) => ({ type, ...fieldStats(documents.filter((doc) => doc.type === type)) })),
    byRule: ruleStats(scored),
    autoApproveErrors,
    autoApproveErrorFields: misreadFieldDistribution(autoApproveErrors),
  };
}

// 잘못된 자동 승인의 틀린 필드를 문서 유형.필드별로 집계, claim 수 내림차순
export function misreadFieldDistribution(errors: readonly AutoApproveErrorCase[]): MisreadFieldStat[] {
  const stats = new Map<string, MisreadFieldStat>();
  const bump = (record: Record<string, number>, key: string) => {
    record[key] = (record[key] ?? 0) + 1;
  };
  for (const error of errors) {
    for (const misread of error.misreads) {
      const documentType = misread.docId.replace(/^set-\d{4}-/, '');
      const key = `${documentType}.${misread.field}`;
      const stat = stats.get(key) ?? { documentType, field: misread.field, claims: 0, byLevel: {}, byInjected: {} };
      stat.claims += 1;
      bump(stat.byLevel, `L${error.level}`);
      for (const kind of misread.injected.length > 0 ? misread.injected : ['NONE']) bump(stat.byInjected, kind);
      stats.set(key, stat);
    }
  }
  return [...stats.values()].sort((a, b) => b.claims - a.claims || `${a.documentType}.${a.field}`.localeCompare(`${b.documentType}.${b.field}`));
}
