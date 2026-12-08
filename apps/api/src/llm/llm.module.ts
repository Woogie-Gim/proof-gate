import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import type { InjectionConfig } from './error-injection';
import { LLM_PROVIDER, type LlmProvider } from './llm.types';
import { loadMockFixtures } from './mock-fixtures';
import { MockLlmProvider } from './mock-llm.provider';

// env의 시드와 종류별 비율로 오류 주입 설정 구성
export function injectionConfigFromEnv(config: ConfigService<Env, true>): InjectionConfig {
  return {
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

// MOCK_LLM 값으로 제공자 선택, 실모델 제공자가 없으면 기동 시점에 실패
function createProvider(config: ConfigService<Env, true>): LlmProvider {
  if (!config.get('MOCK_LLM', { infer: true })) {
    throw new Error('실모델 제공자 미구현, MOCK_LLM=true로 실행');
  }
  return new MockLlmProvider(loadMockFixtures(config.get('MOCK_FIXTURES_PATH', { infer: true })), injectionConfigFromEnv(config));
}

@Module({
  providers: [{ provide: LLM_PROVIDER, useFactory: createProvider, inject: [ConfigService] }],
  exports: [LLM_PROVIDER],
})
export class LlmModule {}
