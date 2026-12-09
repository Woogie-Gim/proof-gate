import type { PipelineStepName } from '../generated/prisma/enums';
import { sha256Hex } from '../storage/storage-key';
import { CONTENT_STEPS } from './step-policy';

// 모델 단계의 모델 ID와 단계별 프롬프트 버전
export interface StepModel {
  model: string;
  promptVersion: string;
}

// 모델 출력이 결과를 정하는 내용 단계
export const MODEL_STEPS: ReadonlySet<PipelineStepName> = new Set(['CLASSIFY', 'EXTRACT']);

// pipeline_steps.content_hash 계산, SPEC 7.2 표
// MASK는 file_hash, 모델 단계는 sha256(file_hash:model:prompt_version), 문서 단계는 null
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
  return sha256Hex(Buffer.from(`${fileHash}:${model.model}:${model.promptVersion}`, 'utf8'));
}
