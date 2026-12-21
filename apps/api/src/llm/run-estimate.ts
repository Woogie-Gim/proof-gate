import type { CallCostEstimate } from './claude-llm.provider';
import type { JudgeEstimateConfig } from './llm-config';

// 실행 전 비용 추정의 문서 단위 계산 (SPEC 7.4)

export const ESTIMATE_STEPS = ['classify', 'extract', 'judge'] as const;
export type EstimateStep = (typeof ESTIMATE_STEPS)[number];

// cost는 기준 추정(보정 출력 토큰, 1시도), maxCost는 최악 추정(max_tokens 전부, 재시도 포함)
export interface StepCost {
  cost: number;
  maxCost: number;
}

export type DocumentEstimate = Record<EstimateStep, StepCost>;

// 문서 1건 호출 수: 기준은 분류 1회와 추출 2회차 각 1시도, 최악은 형식 재시도로 두 배 (API 오류 재시도는 응답이 없어 비용 0)
export const BASE_CALLS_PER_DOC = { classify: 1, extract: 2 };
export const MAX_CALLS_PER_DOC = { classify: 2, extract: 4 };
// 판정 필드 1개의 최악 시도 수, 형식 위반 1회 재시도
export const MAX_JUDGE_ATTEMPTS = 2;

// 단계별 문서당 회차 불일치 필드 수, 판정을 쓰지 않으면 0
export function judgeFieldsPerDocument(config: JudgeEstimateConfig | null, level: number): number {
  if (config === null) return 0;
  const key = String(level);
  if (key !== '1' && key !== '2' && key !== '3') throw new Error(`판정 추정 비율이 없는 열화 단계: L${level}`);
  return config.fieldsPerDocument[key];
}

// 판정 필드 1개 비용은 그 문서 유형에서 가장 비싼 필드 기준, 기대 호출 수를 곱함
export function documentEstimate(classify: CallCostEstimate, extract: CallCostEstimate, judgeField: CallCostEstimate | null, judgeFields: number): DocumentEstimate {
  return {
    classify: { cost: classify.calibrated * BASE_CALLS_PER_DOC.classify, maxCost: classify.worst * MAX_CALLS_PER_DOC.classify },
    extract: { cost: extract.calibrated * BASE_CALLS_PER_DOC.extract, maxCost: extract.worst * MAX_CALLS_PER_DOC.extract },
    judge: judgeField === null || judgeFields === 0
      ? { cost: 0, maxCost: 0 }
      : { cost: judgeField.calibrated * judgeFields, maxCost: judgeField.worst * MAX_JUDGE_ATTEMPTS * judgeFields },
  };
}

export function sumSteps(estimates: readonly DocumentEstimate[]): DocumentEstimate {
  const total = (step: EstimateStep): StepCost => ({
    cost: estimates.reduce((sum, e) => sum + e[step].cost, 0),
    maxCost: estimates.reduce((sum, e) => sum + e[step].maxCost, 0),
  });
  return { classify: total('classify'), extract: total('extract'), judge: total('judge') };
}

export function totalOf(estimate: DocumentEstimate): StepCost {
  return ESTIMATE_STEPS.reduce((sum, step) => ({ cost: sum.cost + estimate[step].cost, maxCost: sum.maxCost + estimate[step].maxCost }), { cost: 0, maxCost: 0 });
}

// 비용이 가장 큰 필드, 같으면 앞선 필드
export function costliestField(costs: readonly { field: string; cost: CallCostEstimate }[]): { field: string; cost: CallCostEstimate } {
  const first = costs[0];
  if (first === undefined) throw new Error('판정 대상 필드가 없음');
  return costs.reduce((best, entry) => (entry.cost.calibrated > best.cost.calibrated ? entry : best), first);
}
