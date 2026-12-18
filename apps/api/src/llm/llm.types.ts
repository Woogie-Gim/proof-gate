import type { DocumentType } from '@proofgate/schema';

// 분류와 추출 제공자 공통 입력, 모델에는 마스킹본 바이트만 전달
export interface LlmInput {
  fileHash: string;
  bytes: Uint8Array;
  mimeType: string;
}

// 재시도 호출 정보, feedback은 직전 출력의 스키마 오류 요약
export interface CallContext {
  attempt: number;
  feedback?: string;
}

// 호출 기록(llm_calls)에 남길 대상 문서, 평가 스크립트처럼 문서가 없으면 null
export interface CallTarget {
  documentId: string | null;
}

// 단계별 프롬프트 버전, 캐시 키와 감사 로그에 사용
export interface PromptVersions {
  classify: string;
  extract: string;
  judge: string;
}

// 판정 호출 정보, candidates는 두 회차 값으로 모의 제공자만 오답 생성에 쓰고 실모델 요청에는 넣지 않음 (SPEC 7.3, 7.5)
export interface JudgeContext extends CallContext, CallTarget {
  candidates: readonly unknown[];
}

// 출력은 검증 전 원시값, 사용 전 반드시 Zod 스키마로 검증
export interface LlmProvider {
  readonly model: string;
  readonly promptVersions: PromptVersions;
  // 판정에 쓰는 대형 모델 ID, JUDGE 캐시 키와 감사 로그에 사용
  readonly judgeModel: string;
  classify(input: LlmInput, context: CallContext & CallTarget): Promise<unknown>;
  extract(input: LlmInput, type: DocumentType, runNo: number, context: CallContext & CallTarget): Promise<unknown>;
  // 회차 불일치 필드 하나를 다시 읽은 { value } 원시 출력
  judgeField(input: LlmInput, type: DocumentType, field: string, context: JudgeContext): Promise<unknown>;
}

export const LLM_PROVIDER = Symbol('LLM_PROVIDER');
