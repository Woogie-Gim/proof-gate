import { z } from 'zod';
import { RULE_IDS, scenarioSchema } from '../label-schema.js';
import { deriveSeed } from '../random.js';
import { assertTuningInput, HoldoutAccessError } from './guard.js';
import { DatasetVersionError, type SplitManifest } from './manifest.js';
import type { SplitName } from './split.js';

// 실모델 기준선용 개발용 층화 표본 (SPEC 6.6), 분할 매니페스트만의 순수 함수
// 목록은 우선순위 순서라 바퀴마다 규칙 세트가 먼저 들어감

export const sampleConfigSchema = z.object({
  seed: z.int().nonnegative(),
  perRule: z.int().positive().default(3),
  // R-03 원 세트를 포함한 정상 세트 수
  normal: z.int().positive().default(23),
});
export type SampleConfigInput = z.input<typeof sampleConfigSchema>;

const sampleSetSchema = z.object({
  setId: z.string().regex(/^set-\d{4}$/),
  scenario: scenarioSchema,
  variant: z.string().min(1).nullable(),
  duplicateOf: z.string().nullable(),
});

export const sampleManifestSchema = z.object({
  name: z.string().min(1),
  datasetVersion: z.string().min(1),
  split: z.literal('dev'),
  config: sampleConfigSchema,
  counts: z.record(scenarioSchema, z.int().nonnegative()),
  sets: z.array(sampleSetSchema),
});
export type SampleManifest = z.infer<typeof sampleManifestSchema>;
type SampleSet = z.infer<typeof sampleSetSchema>;

export class SampleConstraintError extends Error {}

// eval:run 표본 실행 조건: 개발용 분할에서만, 현재 분할과 같은 평가셋 버전, 모든 세트가 개발용 (SPEC 6.6, 6.8)
export function assertSampleForRun(sample: Pick<SampleManifest, 'name' | 'datasetVersion' | 'sets'>, manifest: SplitManifest, split: SplitName): void {
  if (split !== 'dev') throw new HoldoutAccessError('--sample은 개발용 분할 전용, --split holdout과 함께 쓸 수 없음');
  if (sample.datasetVersion !== manifest.version) {
    throw new DatasetVersionError(`표본 ${sample.name}의 평가셋 버전 ${sample.datasetVersion}이 현재 분할 ${manifest.version}과 다름`);
  }
  assertTuningInput(sample.sets, manifest);
}

export function sampleName(datasetVersion: string, size: number): string {
  return `${datasetVersion}-real-baseline-n${size}`;
}

// 1바퀴는 1세트, 나머지는 남은 수를 남은 바퀴에 고르게
function normalQuotas(total: number, rounds: number): number[] {
  const first = Math.min(1, total);
  const quotas = [first];
  let left = total - first;
  for (let round = 1; round < rounds; round += 1) {
    const quota = Math.ceil(left / (rounds - round));
    quotas.push(quota);
    left -= quota;
  }
  return quotas;
}

export function stratifiedSample(manifest: SplitManifest, input: SampleConfigInput): SampleManifest {
  const config = sampleConfigSchema.parse(input);
  const toSample = (set: SplitManifest['sets'][number]): SampleSet => ({ setId: set.setId, scenario: set.scenario, variant: set.variant, duplicateOf: set.duplicateOf });
  const dev = manifest.sets.filter((set) => set.split === 'dev');
  const shuffled = (sets: typeof dev) =>
    sets
      .map((set) => ({ set, order: deriveSeed(config.seed, 'real-sample', set.setId) }))
      .sort((a, b) => a.order - b.order || a.set.setId.localeCompare(b.set.setId))
      .map(({ set }) => set);

  const rulePools = new Map(RULE_IDS.map((rule) => [rule, shuffled(dev.filter((set) => set.scenario === rule)).slice(0, config.perRule)]));
  for (const [rule, pool] of rulePools) {
    if (pool.length < config.perRule) throw new SampleConstraintError(`${rule} 개발용 세트 ${pool.length}개 < 규칙별 ${config.perRule}`);
  }

  // R-03 원 세트는 정상 몫에 포함하고 R-03 세트 바로 앞에 둠
  const originals = new Set((rulePools.get('R-03') ?? []).map((set) => set.duplicateOf).filter((id): id is string => id !== null));
  const regularNormal = config.normal - originals.size;
  if (regularNormal < 1) throw new SampleConstraintError(`정상 ${config.normal}세트가 R-03 원 세트 ${originals.size}개보다 많아야 함`);

  const normals = shuffled(dev.filter((set) => set.scenario === 'NORMAL' && !originals.has(set.setId)));
  const variants = [...new Set(normals.map((set) => set.variant).filter((v): v is string => v !== null))].sort();
  const variantFirst = variants.map((variant) => normals.find((set) => set.variant === variant)).filter((set) => set !== undefined);
  const normalPool = [...variantFirst, ...normals.filter((set) => !variantFirst.includes(set))].slice(0, regularNormal);
  if (normalPool.length < regularNormal) throw new SampleConstraintError(`개발용 정상 세트 ${normalPool.length}개 < ${regularNormal}`);

  const byId = new Map(dev.map((set) => [set.setId, set]));
  const picked: SampleSet[] = [];
  const has = new Set<string>();
  const push = (set: SplitManifest['sets'][number]) => {
    if (has.has(set.setId)) return;
    has.add(set.setId);
    picked.push(toSample(set));
  };

  const quotas = normalQuotas(regularNormal, config.perRule);
  let nextNormal = 0;
  // 바퀴마다 규칙 세트를 먼저 두어 앞부분만 실행해도 모든 규칙이 들어가게 함
  for (let round = 0; round < config.perRule; round += 1) {
    for (const rule of RULE_IDS) {
      const set = rulePools.get(rule)?.[round];
      if (set === undefined) continue;
      const original = set.duplicateOf === null ? undefined : byId.get(set.duplicateOf);
      if (set.duplicateOf !== null && original === undefined) throw new SampleConstraintError(`${set.setId}의 원 세트 ${set.duplicateOf}가 개발용에 없음`);
      if (original !== undefined) push(original);
      push(set);
    }
    for (const set of normalPool.slice(nextNormal, nextNormal + (quotas[round] ?? 0))) push(set);
    nextNormal += quotas[round] ?? 0;
  }

  assertTuningInput(picked, manifest);
  const counts: Record<string, number> = {};
  for (const set of picked) counts[set.scenario] = (counts[set.scenario] ?? 0) + 1;
  return sampleManifestSchema.parse({
    name: sampleName(manifest.version, picked.length),
    datasetVersion: manifest.version,
    split: 'dev',
    config,
    counts,
    sets: picked,
  });
}
