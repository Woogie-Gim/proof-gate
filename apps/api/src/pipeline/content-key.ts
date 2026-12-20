import type { PipelineStepName } from '../generated/prisma/enums';
import { sha256Hex } from '../storage/storage-key';
import { CONTENT_STEPS } from './step-policy';

// 모델 단계의 모델 ID와 단계별 프롬프트 버전, upstreamKey는 앞 단계 결과에 의존하는 단계(JUDGE)의 앞 단계 키
// QUALITY는 model 'quality'와 품질 설정 버전
export interface StepModel {
  model: string;
  promptVersion: string;
  upstreamKey?: string;
}

// 모델 출력이나 계산 버전이 결과를 정해 키에 버전을 넣는 내용 단계
export const MODEL_STEPS: ReadonlySet<PipelineStepName> = new Set(['QUALITY', 'CLASSIFY', 'EXTRACT', 'JUDGE']);

// pipeline_steps.content_hash 계산, SPEC 7.2 표
// MASK는 file_hash, 품질은 sha256(file_hash:quality:품질 버전), 분류와 추출은 sha256(file_hash:model:prompt_version), 판정은 sha256(EXTRACT 키:model:prompt_version), 문서 단계는 null
export function contentKey(step: PipelineStepName, fileHash: string, model?: StepModel): string | null {
  if (!CONTENT_STEPS.has(step)) {
    return null;
  }
  if (!MODEL_STEPS.has(step)) {
    return fileHash;
  }
  if (model === undefined) {
    throw new Error(`${step} 키 계산에 모델과 프롬프트 버전 필요`);
  }
  if (step === 'JUDGE' && model.upstreamKey === undefined) {
    throw new Error('JUDGE 키 계산에 EXTRACT 키 필요');
  }
  const basis = step === 'JUDGE' ? model.upstreamKey : fileHash;
  return sha256Hex(Buffer.from(`${basis}:${model.model}:${model.promptVersion}`, 'utf8'));
}
