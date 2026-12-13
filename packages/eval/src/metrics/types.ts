import type { DocumentType, ExtractedDocument } from '@proofgate/schema';
import type { ClaimSetLabel, RuleId, Scenario } from '../label-schema.js';
import type { FieldMatch } from './field-compare.js';
import type { Ratio } from './ratio.js';

// 지표 계산 입력과 출력, 파이프라인 결과를 담기만 하고 DB에 의존하지 않음

export type Route = 'AUTO_APPROVED' | 'NEEDS_REVIEW';

// 파이프라인이 처리한 문서 1건, docId는 정답 라벨의 문서 ID
export interface EvalDocument {
  docId: string;
  predictedType: DocumentType | null;
  // EXTRACT 채택 값, 분류 실패나 추출 실패면 null
  fields: ExtractedDocument | null;
  reasons: string[];
  // 모의 제공자가 이 문서에 주입한 오류 종류, 실모델은 빈 배열
  injected: string[];
}

// 세트 하나를 열화 단계 하나로 올린 claim 1건
export interface EvalCase {
  setId: string;
  level: number;
  label: ClaimSetLabel;
  route: Route;
  documents: EvalDocument[];
}

export interface FieldStats {
  documents: number;
  classification: Ratio;
  accuracy: Ratio;
  nullRate: Ratio;
}

export interface ClaimStats {
  claims: number;
  autoProcessing: Ratio;
  errorDetection: Ratio;
  falsePositive: Ratio;
  autoApproveError: Ratio;
  // 자동 승인 오류 분해, 분모는 모두 자동 승인 claim 수
  missedViolation: Ratio;
  valueMisread: Ratio;
  bothErrors: Ratio;
}

export interface RuleStats {
  ruleId: RuleId;
  routed: Ratio;
  reasonMatched: Ratio;
}

export type AutoApproveErrorKind = 'MISSED_VIOLATION' | 'VALUE_MISREAD';

export interface MisreadField extends FieldMatch {
  docId: string;
  injected: string[];
}

export interface AutoApproveErrorCase {
  setId: string;
  level: number;
  scenario: Scenario;
  kinds: AutoApproveErrorKind[];
  violations: RuleId[];
  misreads: MisreadField[];
}

// 잘못된 자동 승인에서 틀린 필드의 문서 유형.필드별 집계, 신뢰도 신호 설계 입력
export interface MisreadFieldStat {
  documentType: string;
  field: string;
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
  autoApproveErrorFields: MisreadFieldStat[];
}
