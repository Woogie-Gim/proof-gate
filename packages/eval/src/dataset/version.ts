import type { GeneratorConfig } from '../config.js';
import type { ClaimSetLabel } from '../label-schema.js';
import { canonicalJson, sha256Text } from './hash.js';
import type { SplitConfig } from './split.js';

// 평가셋 버전 식별자 (SPEC 6.8)

// 라벨은 같고 이미지만 바뀌는 변경(템플릿, 열화 파라미터)이 있으면 올림
export const RENDER_VERSION = 1;

export function datasetVersion(generator: GeneratorConfig, sets: readonly ClaimSetLabel[], split: SplitConfig): string {
  const digest = sha256Text(canonicalJson({ generator, labels: sets, split, renderVersion: RENDER_VERSION }));
  return `seed${generator.seed}-n${sets.length}-${digest.slice(0, 8)}`;
}
