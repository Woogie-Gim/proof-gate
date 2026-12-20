import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { loadQualityConfig } from './quality-score';

// 품질 설정 주입 토큰, 기동 시 한 번 읽고 형식이 틀리면 기동 실패
export const QUALITY_CONFIG = Symbol('QUALITY_CONFIG');

@Module({
  providers: [
    {
      provide: QUALITY_CONFIG,
      useFactory: (config: ConfigService<Env, true>) => loadQualityConfig(config.get('QUALITY_CONFIG_PATH', { infer: true })),
      inject: [ConfigService],
    },
  ],
  exports: [QUALITY_CONFIG],
})
export class QualityModule {}
