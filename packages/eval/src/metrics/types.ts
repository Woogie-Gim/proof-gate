import type { DocumentType, ExtractedDocument } from '@proofgate/schema';
import type { ClaimSetLabel, RuleId, Scenario } from '../label-schema.js';
import type { MisreadWeight } from './core-fields.js';
import type { FieldMatch } from './field-compare.js';
import type { Ratio } from './ratio.js';

// 지표 계산 입력과 출력, 파이프라인 결과를 담기만 하고 DB에 의존하지 않음

export type Route = 'AUTO_APPROVED' | 'NEEDS_REVIEW';

// EXTRACT 회차 1건, 두 시도 모두 스키마 위반이면 ok false와 fields null
export interface ExtractRunRecord {
  ok: boolean;
  fields: ExtractedDocument | null;
  attempts: number;
}

// 모델 호출 시도 1건 (llm_calls 1행)
export interface LlmCallRecord {
  step: string;
  success: boolean;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
}

// 파이프라인이 처리한 문서 1건, docId는 정답 라벨의 문서 ID
export interface EvalDocument {
  docId: string;
  predictedType: DocumentType | null;
  // EXTRACT 채택 값, 분류 실패나 추출 실패면 null
  fields: ExtractedDocument | null;
  reasons: string[];
  // 모의 제공자가 이 문서에 주입한 오류 종류, 실모델은 빈 배열
  injected: string[];
  // 실모델 분석용 두 회차 추출 결과, 분류 실패면 없음
  runs?: ExtractRunRecord[] | undefined;
  // 이 문서의 모델 호출 기록, 재사용된 문서는 빈 배열
  calls?: LlmCallRecord[] | undefined;
}

// 세트 하나를 열화 단계 하나로 올린 claim 1건
export interface EvalCase {
  setId: string;
  level: number;
  label: ClaimSetLabel;
  route: Route;
  documents: EvalDocument[];
  // 업로드부터 마지막 문서 분기까지
  durationMs?: number | undefined;
}

export interface FieldStats {
  documents: number;
  classification: Ratio;
  accuracy: Ratio;
  nullRate: Ratio;
}

export interface ClaimStats {
  claims: number;
  // 전체 claim 기준 자동 처리율 (보조)
  autoProcessing: Ratio;
  // 정상 claim 기준 자동 처리율, 목표 70%의 기준 (SPEC 6.4)
  autoProcessingNormal: Ratio;
  errorDetection: Ratio;
  falsePositive: Ratio;
  // 위반 놓침 또는 핵심 필드 오독
  autoApproveError: Ratio;
  // 자동 승인 오류 분해, 분모는 모두 자동 승인 claim 수
  missedViolation: Ratio;
  coreMisread: Ratio;
  bothErrors: Ratio;
  // 비핵심 필드 오독 claim, 자동 승인 오류에는 넣지 않음
  nonCoreMisread: Ratio;
  // 2026-12-17 이전 정의, 위반 놓침 또는 필드 하나라도 오독
  autoApproveErrorV1: Ratio;
}

export interface RuleStats {
  ruleId: RuleId;
  routed: Ratio;
  reasonMatched: Ratio;
}

export type AutoApproveErrorKind = 'MISSED_VIOLATION' | 'CORE_MISREAD';

export interface MisreadField extends FieldMatch {
  docId: string;
  injected: string[];
}

export interface AutoApproveErrorCase {
  setId: string;
  level: number;
  scenario: Scenario;
  // 비핵심 오독만 있는 자동 승인 claim은 빈 배열
  kinds: AutoApproveErrorKind[];
  violations: RuleId[];
  // 핵심과 비핵심 오독 모두, 각 항목의 weight로 구분
  misreads: MisreadField[];
}

// 잘못된 자동 승인에서 틀린 필드의 문서 유형.필드별 집계, 신뢰도 신호 설계 입력
export interface MisreadFieldStat {
  documentType: string;
  field: string;
  weight: MisreadWeight;
  // 이 필드가 틀린 채 자동 승인된 claim 수
  claims: number;
  byLevel: Record<string, number>;
  // 모의 주입 종류별 건수, 주입 없이 틀린 경우는 NONE
  byInjected: Record<string, number>;
}

export interface EvalMetrics {
  overall: { fields: FieldStats; claims: ClaimStats };
  byLevel: { level: number; fields: FieldStats; claims: ClaimStats }[];
  byDocumentType: ({ type: DocumentType } & FieldStats)[];
  byRule: RuleStats[];
  autoApproveErrors: AutoApproveErrorCase[];
  // 자동 승인 오류는 아니지만 비핵심 필드가 틀린 채 자동 승인된 claim
  nonCoreMisreads: AutoApproveErrorCase[];
  // 위 두 목록의 틀린 필드 분포
  autoApproveErrorFields: MisreadFieldStat[];
}
