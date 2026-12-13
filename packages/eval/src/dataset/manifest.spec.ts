import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateDataset } from '../generate.js';
import { HoldoutAccessError, assertInSplit, assertTuningInput, selectSplit } from './guard.js';
import { canonicalJson } from './hash.js';
import { DatasetVersionError, assertManifestMatches, buildSplitManifest, manifestFileName, manifestMismatches, splitManifestSchema } from './manifest.js';

const DATASETS_DIR = join(__dirname, '..', '..', 'datasets');

describe('canonicalJson', () => {
  it('키 순서와 무관', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: [2, { x: 2, y: 1 }] }, b: 1 }));
  });
});

describe('buildSplitManifest', () => {
  const dataset = generateDataset({ seed: 42 });
  const manifest = buildSplitManifest(dataset, { seed: 42 });

  it('같은 시드면 같은 매니페스트와 버전', () => {
    expect(buildSplitManifest(generateDataset({ seed: 42 }), { seed: 42 })).toEqual(manifest);
    expect(manifest.version).toMatch(/^seed42-n240-[0-9a-f]{8}$/);
  });

  it('커밋된 seed 42 매니페스트와 재생성 결과가 같음 (분할 고정)', () => {
    const path = join(DATASETS_DIR, manifestFileName(manifest.version));
    expect(existsSync(path), `${path} 없음: 생성기나 분할이 바뀌었으면 새 버전 매니페스트를 만들고 SPEC 6.8에 이유 기록`).toBe(true);
    const committed = splitManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')));

    expect(committed).toEqual(manifest);
    expect(manifestMismatches(committed, dataset)).toEqual([]);
  });

  it('분할별 개수가 SPEC 6.8 구성과 같음', () => {
    expect(manifest.counts.dev).toMatchObject({ NORMAL: 105, 'R-01': 7, 'R-09': 7 });
    expect(manifest.counts.holdout).toMatchObject({ NORMAL: 45, 'R-01': 3, 'R-09': 3 });
  });

  it('라벨 값 하나만 바뀌어도 버전이 바뀌고 대조가 실패', () => {
    const changed = structuredClone(dataset);
    const doc = changed.sets[100]?.documents[0];
    if (doc?.fields.type !== 'CLAIM_FORM') throw new Error('테스트 전제: 청구서');
    doc.fields.claimAmount = (doc.fields.claimAmount ?? 0) + 10;

    expect(buildSplitManifest(changed, { seed: 42 }).version).not.toBe(manifest.version);
    expect(manifestMismatches(manifest, changed)).toContain(`${doc.docId} 라벨 해시 다름`);
    expect(() => assertManifestMatches(manifest, changed)).toThrow(DatasetVersionError);
  });

  it('생성 설정이나 분할 설정이 바뀌면 버전이 바뀜', () => {
    expect(buildSplitManifest(dataset, { seed: 7 }).version).not.toBe(manifest.version);
    expect(buildSplitManifest(generateDataset({ seed: 42, referenceDate: '2026-10-31' }), { seed: 42 }).version).not.toBe(manifest.version);
  });
});

describe('홀드아웃 사용 규칙', () => {
  const manifest = buildSplitManifest(generateDataset({ seed: 42 }), { seed: 42 });
  const dev = manifest.sets.filter((s) => s.split === 'dev');
  const holdout = manifest.sets.filter((s) => s.split === 'holdout');

  it('개발용 입력은 통과', () => {
    expect(() => assertTuningInput(dev, manifest)).not.toThrow();
  });

  it('홀드아웃 세트가 하나라도 있으면 튜닝 입력 거부', () => {
    expect(() => assertTuningInput([...dev, holdout[0] as { setId: string }], manifest)).toThrow(HoldoutAccessError);
  });

  it('매니페스트에 없는 세트는 분할을 알 수 없어 거부', () => {
    expect(() => assertTuningInput([{ setId: 'set-9999' }], manifest)).toThrow(HoldoutAccessError);
  });

  it('selectSplit은 한쪽만 남기고 assertInSplit은 다른 쪽 세트를 거부', () => {
    expect(selectSplit(manifest.sets, manifest, 'holdout')).toEqual(holdout);
    expect(() => assertInSplit([dev[0]?.setId ?? ''], manifest, 'dev')).not.toThrow();
    expect(() => assertInSplit([holdout[0]?.setId ?? ''], manifest, 'dev')).toThrow(HoldoutAccessError);
  });
});
