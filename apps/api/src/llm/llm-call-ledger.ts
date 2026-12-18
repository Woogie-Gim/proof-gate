import type { PrismaClient } from '../generated/prisma/client';

// llm_calls.step 값, JUDGE는 회차 불일치 필드 대형 모델 판정
export type LlmStep = 'CLASSIFY' | 'EXTRACT' | 'JUDGE';

// llm_calls 1행, 모델 API 호출 시도 1건
export interface LlmCallRecord {
  documentId: string | null;
  step: LlmStep;
  model: string;
  promptVersion: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  success: boolean;
}

// 호출 기록과 월 누적 비용 조회, 테스트는 메모리 구현으로 대체
export interface LlmCallStore {
  record(call: LlmCallRecord): Promise<void>;
  monthToDateCostUsd(now: Date): Promise<number>;
}

// 월 상한 집계 기준, UTC 달의 시작 시각
export function monthStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export class PrismaLlmCallStore implements LlmCallStore {
  constructor(private readonly db: Pick<PrismaClient, 'llmCall'>) {}

  async record(call: LlmCallRecord): Promise<void> {
    await this.db.llmCall.create({ data: call });
  }

  async monthToDateCostUsd(now: Date): Promise<number> {
    const { _sum } = await this.db.llmCall.aggregate({ _sum: { costUsd: true }, where: { createdAt: { gte: monthStartUtc(now) } } });
    return _sum.costUsd === null ? 0 : Number(_sum.costUsd.toString());
  }
}
