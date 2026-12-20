import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { loadConfidenceConfig } from './confidence-config';

// 신뢰도 결합 설정 주입 토큰, 기동 시 한 번 읽고 형식이 틀리면 기동 실패
export const CONFIDENCE_CONFIG = Symbol('CONFIDENCE_CONFIG');

@Module({
  providers: [
    {
      provide: CONFIDENCE_CONFIG,
      useFactory: (config: ConfigService<Env, true>) => loadConfidenceConfig(config.get('CONFIDENCE_CONFIG_PATH', { infer: true })),
      inject: [ConfigService],
    },
  ],
  exports: [CONFIDENCE_CONFIG],
})
export class ConfidenceModule {}
