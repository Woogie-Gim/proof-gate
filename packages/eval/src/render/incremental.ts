import { labelHash } from '../dataset/hash.js';
import type { ClaimSetLabel } from '../label-schema.js';
import { DEGRADATION_LEVELS } from './degrade.js';
import type { RenderedFile } from './renderer.js';

// 증분 렌더 계획 (SPEC 6.3), 파일 입출력은 호출자가 맡는 순수 함수

export interface RenderPlan {
  // 다시 그리지 않고 manifest에 그대로 남길 항목, 라벨 해시가 없던 이전 형식 항목은 해시를 채움
  reuse: Map<string, RenderedFile[]>;
  // 새로 그릴 세트, 새 세트와 라벨이 바뀌었거나 파일이 빠진 세트
  render: ClaimSetLabel[];
  // 대상에서 빠져 폴더를 지울 세트
  remove: string[];
}

const setIdOf = (file: RenderedFile) => file.png.split('/')[0] ?? '';

export function planIncrementalRender(
  sets: readonly ClaimSetLabel[],
  previous: readonly RenderedFile[],
  exists: (relativePath: string) => boolean,
): RenderPlan {
  const bySet = new Map<string, RenderedFile[]>();
  for (const file of previous) bySet.set(setIdOf(file), [...(bySet.get(setIdOf(file)) ?? []), file]);

  const reuse = new Map<string, RenderedFile[]>();
  const render: ClaimSetLabel[] = [];
  for (const set of sets) {
    const files = bySet.get(set.setId) ?? [];
    const reused = set.documents.flatMap((doc) => {
      const hash = labelHash(doc);
      return DEGRADATION_LEVELS.map((level) => {
        const file = files.find((f) => f.docId === doc.docId && f.params.level === level);
        if (file === undefined || (file.labelHash !== undefined && file.labelHash !== hash) || !exists(file.png) || !exists(file.pdf)) {
          return null;
        }
        const entry: RenderedFile = { ...file, labelHash: hash };
        return entry;
      });
    });
    // 문서 구성이 바뀐 세트(남는 파일이 있는 경우)도 다시 그림
    if (reused.every((file) => file !== null) && files.length === reused.length) {
      reuse.set(set.setId, reused.filter((file): file is RenderedFile => file !== null));
    } else {
      render.push(set);
    }
  }

  const wanted = new Set(sets.map((set) => set.setId));
  return { reuse, render, remove: [...bySet.keys()].filter((setId) => !wanted.has(setId)) };
}
