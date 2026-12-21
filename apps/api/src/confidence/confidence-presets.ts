import type { ConfidenceConfig } from './confidence-config';

// 신뢰도 구성, C가 기본이고 A와 B는 비교용 (SPEC 7.5)
export const CONFIDENCE_PRESETS = ['A', 'B', 'C'] as const;
export type ConfidencePreset = (typeof CONFIDENCE_PRESETS)[number];
export const DEFAULT_CONFIDENCE_PRESET: ConfidencePreset = 'C';

export interface PresetConfig {
  confidence: ConfidenceConfig;
  // 판정 단계 사용 여부, 실제 실행은 JUDGE_ENABLED와 함께 참일 때만
  judgeEnabled: boolean;
}

const ZERO = { name: 0, items: 0, account: 0, numeric: 0 };
const ONE = { name: 1, items: 1, account: 1, numeric: 1 };

// 이전 정의: 품질 감점, 불량 채택 상한, 문서 품질 계수, 형식 검사 없음
export function legacyConfidence(base: ConfidenceConfig): ConfidenceConfig {
  return { ...base, qualityWeights: { agree: ZERO, adopted: ZERO }, poorAdoptedCap: ONE, poorAgreeCap: ONE, documentQualityWeight: 0, formats: [] };
}

// A 2회 비교만, B 판정 추가, C 판정+품질+형식(base 그대로), A와 B는 설정 버전에 접미사
export function confidencePreset(base: ConfidenceConfig, preset: ConfidencePreset): PresetConfig {
  if (preset === 'C') return { confidence: base, judgeEnabled: true };
  return { confidence: { ...legacyConfidence(base), version: `${base.version}-${preset}` }, judgeEnabled: preset === 'B' };
}
