import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { loadConfidenceConfig } from './confidence-config';
import { confidencePreset, type PresetConfig } from './confidence-presets';

// 신뢰도 결합 설정 주입 토큰, 기동 시 한 번 읽고 형식이 틀리면 기동 실패
export const CONFIDENCE_CONFIG = Symbol('CONFIDENCE_CONFIG');
// CONFIDENCE_PRESET 구성의 판정 사용 여부 주입 토큰
export const CONFIDENCE_PRESET_JUDGE = Symbol('CONFIDENCE_PRESET_JUDGE');
const PRESET_CONFIG = Symbol('PRESET_CONFIG');

@Module({
  providers: [
    {
      provide: PRESET_CONFIG,
      useFactory: (config: ConfigService<Env, true>): PresetConfig =>
        confidencePreset(loadConfidenceConfig(config.get('CONFIDENCE_CONFIG_PATH', { infer: true })), config.get('CONFIDENCE_PRESET', { infer: true })),
      inject: [ConfigService],
    },
    { provide: CONFIDENCE_CONFIG, useFactory: (preset: PresetConfig) => preset.confidence, inject: [PRESET_CONFIG] },
    { provide: CONFIDENCE_PRESET_JUDGE, useFactory: (preset: PresetConfig) => preset.judgeEnabled, inject: [PRESET_CONFIG] },
  ],
  exports: [CONFIDENCE_CONFIG, CONFIDENCE_PRESET_JUDGE],
})
export class ConfidenceModule {}
