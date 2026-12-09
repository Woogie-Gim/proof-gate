import { roundUsd } from './cost';

export interface BudgetCheck {
  spentUsd: number;
  estimateUsd: number;
  capUsd: number;
  // 상한을 정하는 환경변수 이름, 오류 메시지에 표시
  capName: string;
}

// 상한 초과로 호출 전에 막힘, 다시 시도해도 같은 결과이므로 큐 재시도 대상이 아님
export class BudgetExceededError extends Error {
  constructor(readonly check: BudgetCheck) {
    const fmt = (value: number) => `$${roundUsd(value).toFixed(6)}`;
    super(
      `비용 상한 초과로 호출 차단: 누적 ${fmt(check.spentUsd)} + 이번 호출 최대 추정 ${fmt(check.estimateUsd)} > 상한 ${fmt(check.capUsd)} (${check.capName})`,
    );
    this.name = 'BudgetExceededError';
  }
}

// 누적 비용과 이번 호출 최대 추정 비용의 합이 상한을 넘으면 차단, 같으면 허용
export function assertWithinBudget(check: BudgetCheck): void {
  if (roundUsd(check.spentUsd + check.estimateUsd) > roundUsd(check.capUsd)) {
    throw new BudgetExceededError(check);
  }
}
