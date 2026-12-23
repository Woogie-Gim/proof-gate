import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { createClaudeProvider } from './claude-provider.factory';
import { type InjectionConfig, injectionProfile } from './error-injection';
import { PrismaLlmCallStore } from './llm-call-ledger';
import { LLM_PROVIDER, type LlmProvider } from './llm.types';
import { loadMockFixtures } from './mock-fixtures';
import { MockLlmProvider } from './mock-llm.provider';

// env의 프로필 또는 시드와 종류별 비율, 모의 판정 오답 비율로 오류 주입 설정 구성
export function injectionConfigFromEnv(config: ConfigService<Env, true>): InjectionConfig {
  const judgeErrorRate = config.get('MOCK_JUDGE_ERROR_RATE', { infer: true });
  const profile = config.get('MOCK_INJECTION_PROFILE', { infer: true });
  if (profile !== undefined) {
    return { ...injectionProfile(profile, config.get('MOCK_ERROR_SEED', { infer: true })), judgeErrorRate };
  }
  return {
    judgeErrorRate,
    seed: config.get('MOCK_ERROR_SEED', { infer: true }),
    rates: {
      valueChange: config.get('MOCK_ERROR_RATE_VALUE_CHANGE', { infer: true }),
      nullField: config.get('MOCK_ERROR_RATE_NULL_FIELD', { infer: true }),
      formatViolation: config.get('MOCK_ERROR_RATE_FORMAT', { infer: true }),
      runMismatch: config.get('MOCK_ERROR_RATE_RUN_MISMATCH', { infer: true }),
      misclassify: config.get('MOCK_ERROR_RATE_MISCLASSIFY', { infer: true }),
    },
  };
}

// MOCK_LLM 값으로 제공자 선택, false일 때만 Claude 제공자
export function createProvider(config: ConfigService<Env, true>, prisma: PrismaService): LlmProvider {
  if (!config.get('MOCK_LLM', { infer: true })) {
    return createClaudeProvider(
      {
        ANTHROPIC_API_KEY: config.get('ANTHROPIC_API_KEY', { infer: true }),
        LLM_CONFIG_PATH: config.get('LLM_CONFIG_PATH', { infer: true }),
        LLM_MODEL_SMALL: config.get('LLM_MODEL_SMALL', { infer: true }),
        LLM_MODEL_LARGE: config.get('LLM_MODEL_LARGE', { infer: true }),
        LLM_IMAGE_MAX_EDGE: config.get('LLM_IMAGE_MAX_EDGE', { infer: true }),
        LLM_MONTHLY_BUDGET_USD: config.get('LLM_MONTHLY_BUDGET_USD', { infer: true }),
        LLM_API_MAX_RETRIES: config.get('LLM_API_MAX_RETRIES', { infer: true }),
      },
      new PrismaLlmCallStore(prisma),
    );
  }
  return new MockLlmProvider(loadMockFixtures(config.get('MOCK_FIXTURES_PATH', { infer: true })), injectionConfigFromEnv(config));
}

@Module({
  providers: [{ provide: LLM_PROVIDER, useFactory: createProvider, inject: [ConfigService, PrismaService] }],
  exports: [LLM_PROVIDER],
})
export class LlmModule {}
