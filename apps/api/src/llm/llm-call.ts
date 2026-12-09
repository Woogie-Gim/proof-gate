import { z } from 'zod';
import type { CallContext } from './llm.types';

// 첫 호출 포함 최대 시도 횟수, 형식 위반 시 1회 재시도
export const MAX_LLM_ATTEMPTS = 2;

// 검증할 출력 자체를 얻지 못한 형식 위반 (refusal, max_tokens 중단, JSON 파싱 실패)
export class ModelOutputFailure {
  constructor(readonly reason: string) {}
}

export type ValidatedResult<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; issues: string; attempts: number };

// 모델 출력을 Zod로 검증, 실패하면 오류 요약을 붙여 재호출하고 끝내 실패하면 ok false 반환
export async function callValidated<S extends z.ZodType>(
  call: (context: CallContext) => Promise<unknown>,
  schema: S,
): Promise<ValidatedResult<z.output<S>>> {
  let feedback: string | undefined;
  for (let attempt = 1; attempt <= MAX_LLM_ATTEMPTS; attempt++) {
    const raw = await call(feedback === undefined ? { attempt } : { attempt, feedback });
    if (raw instanceof ModelOutputFailure) {
      feedback = raw.reason;
      continue;
    }
    const parsed = schema.safeParse(raw);
    if (parsed.success) {
      return { ok: true, value: parsed.data, attempts: attempt };
    }
    feedback = z.prettifyError(parsed.error);
  }
  return { ok: false, issues: feedback ?? '', attempts: MAX_LLM_ATTEMPTS };
}
