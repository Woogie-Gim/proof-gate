import { describe, expect, it } from 'vitest';
import { labelHash } from '../dataset/hash.js';
import { generateDataset } from '../generate.js';
import type { ClaimSetLabel } from '../label-schema.js';
import { DEGRADATION_LEVELS, degradationParams } from './degrade.js';
import { planIncrementalRender } from './incremental.js';
import { renderPath } from './paths.js';
import type { RenderedFile } from './renderer.js';

const { sets } = generateDataset({ seed: 42, expansion: { normalCount: 0, perViolationCount: 0 } });

function filesOf(set: ClaimSetLabel, withHash = true): RenderedFile[] {
  return set.documents.flatMap((doc) =>
    DEGRADATION_LEVELS.map((level) => ({
      docId: doc.docId,
      type: doc.fields.type,
      png: renderPath(set.setId, doc.fields.type, level, 'png'),
      pdf: renderPath(set.setId, doc.fields.type, level, 'pdf'),
      width: 100,
      height: 100,
      params: degradationParams(level, 42, doc.docId),
      ...(withHash ? { labelHash: labelHash(doc) } : {}),
    })),
  );
}

const all = () => true;

describe('planIncrementalRender', () => {
  const head = sets.slice(0, 5);
  const previous = head.flatMap((set) => filesOf(set));

  it('이전과 같은 세트는 재사용하고 새 세트만 그림', () => {
    const plan = planIncrementalRender(sets.slice(0, 8), previous, all);

    expect([...plan.reuse.keys()]).toEqual(head.map((s) => s.setId));
    expect(plan.render.map((s) => s.setId)).toEqual(sets.slice(5, 8).map((s) => s.setId));
    expect(plan.remove).toEqual([]);
  });

  it('라벨이 바뀐 세트는 다시 그림', () => {
    const changed = structuredClone(head);
    const doc = changed[1]?.documents[0];
    if (doc?.fields.type !== 'CLAIM_FORM') throw new Error('테스트 전제: 청구서');
    doc.fields.claimAmount = (doc.fields.claimAmount ?? 0) + 10;

    expect(planIncrementalRender(changed, previous, all).render.map((s) => s.setId)).toEqual([head[1]?.setId]);
  });

  it('PNG나 PDF가 하나라도 없으면 다시 그림', () => {
    const missing = renderPath(head[2]?.setId ?? '', 'RECEIPT', 3, 'pdf');
    const plan = planIncrementalRender(head, previous, (path) => path !== missing);

    expect(plan.render.map((s) => s.setId)).toEqual([head[2]?.setId]);
  });

  it('라벨 해시가 없는 이전 형식 항목은 재사용하며 해시를 채움', () => {
    const legacy = head.flatMap((set) => filesOf(set, false));
    const plan = planIncrementalRender(head, legacy, all);

    expect(plan.render).toEqual([]);
    expect([...plan.reuse.values()].flat().every((file) => file.labelHash !== undefined)).toBe(true);
  });

  it('대상에서 빠진 세트는 지울 목록에 넣음', () => {
    expect(planIncrementalRender(head.slice(0, 3), previous, all).remove).toEqual(head.slice(3).map((s) => s.setId));
  });
});
