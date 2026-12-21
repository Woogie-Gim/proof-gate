import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RULE_IDS } from '../label-schema.js';
import { generateDataset } from '../generate.js';
import { HoldoutAccessError, assertTuningInput } from './guard.js';
import { buildSplitManifest, DatasetVersionError, splitManifestSchema } from './manifest.js';
import { assertSampleForRun, SampleConstraintError, sampleManifestSchema, stratifiedSample } from './sample.js';

const SAMPLES_DIR = join(__dirname, '..', '..', 'datasets', 'samples');

describe('stratifiedSample', () => {
  const manifest = buildSplitManifest(generateDataset({ seed: 42 }), { seed: 42 });
  const sample = stratifiedSample(manifest, { seed: 42 });
  const splitOf = new Map(manifest.sets.map((set) => [set.setId, set.split]));

  it('같은 시드면 같은 목록, 기본 50세트 = 규칙별 3 + 정상 23', () => {
    expect(stratifiedSample(manifest, { seed: 42 })).toEqual(sample);
    expect(sample.sets).toHaveLength(50);
    expect(sample.counts.NORMAL).toBe(23);
    for (const rule of RULE_IDS) expect(sample.counts[rule]).toBe(3);
    expect(new Set(sample.sets.map((s) => s.setId)).size).toBe(50);
  });

  it('개발용 세트만 포함', () => {
    expect(sample.sets.every((set) => splitOf.get(set.setId) === 'dev')).toBe(true);
  });

  it('첫 바퀴는 규칙 9세트와 R-03 원 세트가 먼저 와서 앞 10세트만 실행해도 모든 규칙이 들어감', () => {
    const head = sample.sets.slice(0, 10);
    expect(new Set(head.map((set) => set.scenario))).toEqual(new Set(['NORMAL', ...RULE_IDS]));
    expect(head.filter((set) => set.scenario === 'NORMAL').map((set) => set.setId)).toEqual([head.find((set) => set.scenario === 'R-03')?.duplicateOf]);
    // 11번째가 첫 바퀴의 정상 세트
    expect(sample.sets[10]?.scenario).toBe('NORMAL');
  });

  it('R-03 세트 앞에 원 세트가 정상 세트로 있음 (보조 세트 불필요)', () => {
    sample.sets.forEach((set, index) => {
      if (set.scenario !== 'R-03') return;
      const originalIndex = sample.sets.findIndex((s) => s.setId === set.duplicateOf);
      expect(originalIndex).toBeGreaterThanOrEqual(0);
      expect(originalIndex).toBeLessThan(index);
      expect(sample.sets[originalIndex]?.scenario).toBe('NORMAL');
    });
  });

  it('정상 변형 5종이 모두 포함', () => {
    const variants = new Set(sample.sets.filter((s) => s.scenario === 'NORMAL').map((s) => s.variant).filter((v) => v !== null));
    expect(variants).toEqual(new Set(['AT_LIMIT', 'NEAR_DEADLINE', 'NEAR_LIMIT', 'NO_BANK_COPY', 'SMALL_AMOUNT']));
  });

  it('표본에 홀드아웃 세트가 하나라도 섞이면 튜닝 가드가 거부', () => {
    const holdout = manifest.sets.find((set) => set.split === 'holdout');
    expect(holdout).toBeDefined();
    expect(() => assertTuningInput([...sample.sets, { setId: holdout?.setId ?? '' }], manifest)).toThrow(HoldoutAccessError);
  });

  it('규칙별 개발용 세트보다 많이 요구하면 오류', () => {
    expect(() => stratifiedSample(manifest, { seed: 42, perRule: 8 })).toThrow(SampleConstraintError);
  });

  it('커밋된 표본 매니페스트와 재생성 결과가 같음', () => {
    const path = join(SAMPLES_DIR, `${sample.name}.json`);
    expect(existsSync(path), `${path} 없음: pnpm --filter eval sample -- --seed 42 실행 후 커밋`).toBe(true);
    expect(sampleManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')))).toEqual(sample);
  });
});

describe('assertSampleForRun (eval:run --sample)', () => {
  const manifest = splitManifestSchema.parse(JSON.parse(readFileSync(join(__dirname, '..', '..', 'datasets', 'seed42-n240-4b91f2e3.json'), 'utf8')));
  const sample = sampleManifestSchema.parse(JSON.parse(readFileSync(join(SAMPLES_DIR, 'seed42-n240-4b91f2e3-real-baseline-n50.json'), 'utf8')));
  const holdout = manifest.sets.filter((set) => set.split === 'holdout');

  it('커밋된 표본은 개발용 분할에서 통과', () => {
    expect(() => assertSampleForRun(sample, manifest, 'dev')).not.toThrow();
  });

  it('--split holdout과 함께 쓰면 거부', () => {
    expect(() => assertSampleForRun(sample, manifest, 'holdout')).toThrow(HoldoutAccessError);
  });

  it('홀드아웃 세트가 하나라도 섞인 표본은 어느 세트든 거부', () => {
    expect(holdout).toHaveLength(72);
    for (const set of holdout) {
      expect(() => assertSampleForRun({ ...sample, sets: [...sample.sets, { ...set, duplicateOf: null, variant: null }] }, manifest, 'dev')).toThrow(HoldoutAccessError);
    }
  });

  it('평가셋 버전이 다르면 거부', () => {
    expect(() => assertSampleForRun({ ...sample, datasetVersion: 'seed42-n240-00000000' }, manifest, 'dev')).toThrow(DatasetVersionError);
  });
});
