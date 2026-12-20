import type { PipelineStepName, StepStatus } from '../generated/prisma/enums';

// 단계 행 상태로 이번 실행 동작 결정, SPEC 7.2 표

export type StepDecision = 'insert' | 'reuse' | 'retry' | 'busy';

// 이 시간보다 오래된 RUNNING은 멈춘 실행으로 보고 넘겨받음
export const STALE_RUNNING_MS = 5 * 60_000;

// 파일 내용만으로 결과가 정해져 content_hash로 재사용하는 단계
export const CONTENT_STEPS: ReadonlySet<PipelineStepName> = new Set(['MASK', 'QUALITY', 'CLASSIFY', 'EXTRACT', 'JUDGE']);

export interface ExistingStep {
  status: StepStatus;
  startedAt: Date;
}

export function decideStep(existing: ExistingStep | null, now: Date, staleMs = STALE_RUNNING_MS): StepDecision {
  if (existing === null) {
    return 'insert';
  }
  switch (existing.status) {
    case 'SUCCEEDED':
      return 'reuse';
    case 'FAILED':
      return 'retry';
    case 'RUNNING':
      return now.getTime() - existing.startedAt.getTime() >= staleMs ? 'retry' : 'busy';
  }
}
