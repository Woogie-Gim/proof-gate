import Anthropic from '@anthropic-ai/sdk';
import type { Env } from '../config/env';
import { type BudgetSource, ClaudeLlmProvider } from './claude-llm.provider';
import type { LlmCallStore } from './llm-call-ledger';
import { loadLlmConfig } from './llm-config';

export type ClaudeEnv = Pick<
  Env,
  'ANTHROPIC_API_KEY' | 'LLM_CONFIG_PATH' | 'LLM_MODEL_SMALL' | 'LLM_MODEL_LARGE' | 'LLM_IMAGE_MAX_EDGE' | 'LLM_MONTHLY_BUDGET_USD' | 'LLM_API_MAX_RETRIES'
>;

// llm_calls UTC 월 합계 기준 월 비용 상한
export function monthlyBudget(store: LlmCallStore, capUsd: number): BudgetSource {
  return { name: 'LLM_MONTHLY_BUDGET_USD', capUsd, spentUsd: (now) => store.monthToDateCostUsd(now) };
}

// 워커와 평가 스크립트 공용, SDK 내부 재시도는 끄고 제공자가 시도마다 기록하며 백오프
export function createClaudeProvider(env: ClaudeEnv, store: LlmCallStore, extraBudgets: BudgetSource[] = []): ClaudeLlmProvider {
  if (!env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY 미설정, 실모델 제공자를 만들 수 없음');
  }
  const config = loadLlmConfig(env.LLM_CONFIG_PATH, { small: env.LLM_MODEL_SMALL, large: env.LLM_MODEL_LARGE });
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0 });
  return new ClaudeLlmProvider({
    client: client.messages,
    store,
    config,
    imageMaxEdge: env.LLM_IMAGE_MAX_EDGE,
    maxApiRetries: env.LLM_API_MAX_RETRIES,
    budgets: [monthlyBudget(store, env.LLM_MONTHLY_BUDGET_USD), ...extraBudgets],
  });
}
