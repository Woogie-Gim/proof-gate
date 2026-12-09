import { describe, expect, it } from 'vitest';
import { assertWithinBudget, BudgetExceededError } from './budget-guard';

const CAP = { capUsd: 5, capName: 'LLM_MONTHLY_BUDGET_USD' };

describe('assertWithinBudget', () => {
  it('누적과 추정의 합이 상한 이하이면 통과한다', () => {
    expect(() => assertWithinBudget({ ...CAP, spentUsd: 1.2, estimateUsd: 0.002 })).not.toThrow();
  });

  it('합이 상한과 같으면 통과한다', () => {
    expect(() => assertWithinBudget({ ...CAP, spentUsd: 4.99, estimateUsd: 0.01 })).not.toThrow();
  });

  it('합이 상한을 넘으면 호출 전에 막는다', () => {
    expect(() => assertWithinBudget({ ...CAP, spentUsd: 4.995, estimateUsd: 0.01 })).toThrow(BudgetExceededError);
  });

  it('이미 상한에 닿았으면 추정이 작아도 막는다', () => {
    expect(() => assertWithinBudget({ ...CAP, spentUsd: 5, estimateUsd: 0.000001 })).toThrow(BudgetExceededError);
  });

  it('오류 메시지에 누적, 추정, 상한과 환경변수 이름이 있다', () => {
    try {
      assertWithinBudget({ ...CAP, spentUsd: 5.1, estimateUsd: 0.002 });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetExceededError);
      const message = (error as Error).message;
      expect(message).toContain('$5.100000');
      expect(message).toContain('$0.002000');
      expect(message).toContain('$5.000000');
      expect(message).toContain('LLM_MONTHLY_BUDGET_USD');
    }
  });

  it('상한 0은 모든 호출을 막는다', () => {
    expect(() => assertWithinBudget({ capUsd: 0, capName: 'EVAL_RUN_BUDGET_USD', spentUsd: 0, estimateUsd: 0.000001 })).toThrow('EVAL_RUN_BUDGET_USD');
  });
});
