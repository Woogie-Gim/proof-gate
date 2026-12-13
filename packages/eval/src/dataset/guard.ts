import type { SplitManifest } from './manifest.js';
import type { SplitName } from './split.js';

// 홀드아웃 사용 규칙 강제 (SPEC 6.8), 튜닝은 개발용만, 홀드아웃은 최종 리포트만

export class HoldoutAccessError extends Error {}

function splitIndex(manifest: SplitManifest): Map<string, SplitName> {
  return new Map(manifest.sets.map((set) => [set.setId, set.split]));
}

// 임계값, 가중치, 핵심 필드 같은 튜닝 도구의 입력 검사, 홀드아웃이나 매니페스트 밖 세트는 거부
export function assertTuningInput(items: Iterable<{ setId: string }>, manifest: SplitManifest): void {
  const index = splitIndex(manifest);
  const holdout = new Set<string>();
  const unknown = new Set<string>();
  for (const { setId } of items) {
    const split = index.get(setId);
    if (split === undefined) unknown.add(setId);
    else if (split === 'holdout') holdout.add(setId);
  }
  if (holdout.size > 0) {
    throw new HoldoutAccessError(`튜닝 입력에 홀드아웃 세트 ${holdout.size}개 (${[...holdout].slice(0, 5).join(', ')}), 튜닝은 개발용만 사용`);
  }
  if (unknown.size > 0) {
    throw new HoldoutAccessError(`매니페스트 ${manifest.version}에 없는 세트 ${[...unknown].slice(0, 5).join(', ')}, 분할을 확인할 수 없어 거부`);
  }
}

// 한쪽 분할의 항목만 남김
export function selectSplit<T extends { setId: string }>(items: readonly T[], manifest: SplitManifest, split: SplitName): T[] {
  const index = splitIndex(manifest);
  return items.filter((item) => index.get(item.setId) === split);
}

// 명시적으로 고른 세트가 모두 해당 분할인지 확인
export function assertInSplit(setIds: readonly string[], manifest: SplitManifest, split: SplitName): void {
  const index = splitIndex(manifest);
  const outside = setIds.filter((id) => index.get(id) !== split);
  if (outside.length > 0) {
    throw new HoldoutAccessError(`${split} 분할이 아닌 세트: ${outside.join(', ')}`);
  }
}
