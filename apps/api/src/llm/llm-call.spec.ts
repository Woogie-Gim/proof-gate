import { receiptSchema } from '@proofgate/schema';
import { describe, expect, it } from 'vitest';
import { callValidated, ModelOutputFailure } from './llm-call';
import type { CallContext } from './llm.types';

const valid = { type: 'RECEIPT', hospital: '가나의원', treatmentDate: '2026-11-15', patientName: '홍길순', paidAmount: 48_000 };
const invalid = { ...valid, paidAmount: '48,000원' };

// 시도 순서대로 출력을 돌려주고 받은 컨텍스트를 기록하는 가짜 호출
function scripted(...outputs: unknown[]) {
  const contexts: CallContext[] = [];
  const call = (context: CallContext) => {
    contexts.push(context);
    return Promise.resolve(outputs[contexts.length - 1]);
  };
  return { call, contexts };
}

describe('callValidated', () => {
  it('첫 시도 통과면 1회 호출', async () => {
    const { call, contexts } = scripted(valid);
    await expect(callValidated(call, receiptSchema)).resolves.toEqual({ ok: true, value: valid, attempts: 1 });
    expect(contexts).toEqual([{ attempt: 1 }]);
  });

  it('형식 위반이면 오류 요약을 붙여 1회 재시도 후 통과', async () => {
    const { call, contexts } = scripted(invalid, valid);
    const result = await callValidated(call, receiptSchema);

    expect(result).toEqual({ ok: true, value: valid, attempts: 2 });
    expect(contexts[1]?.attempt).toBe(2);
    expect(contexts[1]?.feedback).toContain('paidAmount');
  });

  it('재시도도 실패하면 2회에서 멈추고 ok false', async () => {
    const { call, contexts } = scripted(invalid, invalid, valid);
    const result = await callValidated(call, receiptSchema);

    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(2);
    expect(contexts).toHaveLength(2);
  });

  it('출력을 얻지 못한 형식 위반은 그 사유를 피드백으로 재시도', async () => {
    const { call, contexts } = scripted(new ModelOutputFailure('max_tokens에 닿아 출력이 잘림'), valid);
    await expect(callValidated(call, receiptSchema)).resolves.toEqual({ ok: true, value: valid, attempts: 2 });
    expect(contexts[1]?.feedback).toBe('max_tokens에 닿아 출력이 잘림');
  });
});
