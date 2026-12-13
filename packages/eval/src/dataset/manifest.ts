import { documentTypeSchema } from '@proofgate/schema';
import { z } from 'zod';
import { generatorConfigSchema } from '../config.js';
import type { Dataset } from '../generate.js';
import { SCENARIOS, type Scenario, scenarioSchema } from '../label-schema.js';
import { labelHash } from './hash.js';
import { SPLITS, type SplitConfigInput, assignSplits, splitConfigSchema, splitNameSchema } from './split.js';
import { RENDER_VERSION, datasetVersion } from './version.js';

// 커밋해 고정하는 분할 매니페스트 (packages/eval/datasets/{version}.json)

const setIdSchema = z.string().regex(/^set-\d{4}$/);

export const splitManifestSchema = z.object({
  version: z.string().min(1),
  renderVersion: z.int().positive(),
  generator: generatorConfigSchema,
  split: splitConfigSchema,
  counts: z.record(splitNameSchema, z.record(scenarioSchema, z.int().nonnegative())),
  sets: z.array(
    z.object({
      setId: setIdSchema,
      split: splitNameSchema,
      scenario: scenarioSchema,
      variant: z.string().min(1).nullable(),
      duplicateOf: setIdSchema.nullable(),
      documents: z.array(z.object({ docId: z.string().min(1), type: documentTypeSchema, labelHash: z.string().regex(/^[0-9a-f]{64}$/) })),
    }),
  ),
});
export type SplitManifest = z.infer<typeof splitManifestSchema>;

export class DatasetVersionError extends Error {}

export function manifestFileName(version: string): string {
  return `${version}.json`;
}

export function buildSplitManifest(dataset: Dataset, splitInput: SplitConfigInput): SplitManifest {
  const split = splitConfigSchema.parse(splitInput);
  const assignment = assignSplits(dataset.sets, split);
  const counts = Object.fromEntries(
    SPLITS.map((name) => [
      name,
      Object.fromEntries(
        SCENARIOS.map((scenario) => [
          scenario,
          dataset.sets.filter((set) => set.scenario === scenario && assignment.get(set.setId) === name).length,
        ]),
      ) as Record<Scenario, number>,
    ]),
  );

  return splitManifestSchema.parse({
    version: datasetVersion(dataset.manifest.config, dataset.sets, split),
    renderVersion: RENDER_VERSION,
    generator: dataset.manifest.config,
    split,
    counts,
    sets: dataset.sets.map((set) => ({
      setId: set.setId,
      split: assignment.get(set.setId),
      scenario: set.scenario,
      variant: set.variant,
      duplicateOf: set.expected.duplicateOf,
      documents: set.documents.map((doc) => ({ docId: doc.docId, type: doc.fields.type, labelHash: labelHash(doc) })),
    })),
  });
}

// 현재 라벨이 매니페스트를 만든 평가셋과 같은지 확인, 다른 점 목록 (빈 배열이면 일치)
export function manifestMismatches(manifest: SplitManifest, dataset: Dataset): string[] {
  const problems: string[] = [];
  const current = datasetVersion(dataset.manifest.config, dataset.sets, manifest.split);
  if (current !== manifest.version) problems.push(`버전 ${manifest.version} != 현재 ${current}`);
  if (manifest.renderVersion !== RENDER_VERSION) problems.push(`렌더 버전 ${manifest.renderVersion} != 현재 ${RENDER_VERSION}`);

  const bySetId = new Map(dataset.sets.map((set) => [set.setId, set]));
  if (manifest.sets.length !== dataset.sets.length) problems.push(`세트 수 ${manifest.sets.length} != 현재 ${dataset.sets.length}`);
  for (const entry of manifest.sets) {
    const set = bySetId.get(entry.setId);
    if (set === undefined) {
      problems.push(`${entry.setId} 현재 라벨에 없음`);
      continue;
    }
    if (set.scenario !== entry.scenario) problems.push(`${entry.setId} 시나리오 ${entry.scenario} != 현재 ${set.scenario}`);
    const hashes = new Map(set.documents.map((doc) => [doc.docId, labelHash(doc)]));
    if (hashes.size !== entry.documents.length) problems.push(`${entry.setId} 문서 수 다름`);
    for (const doc of entry.documents) {
      if (hashes.get(doc.docId) !== doc.labelHash) problems.push(`${doc.docId} 라벨 해시 다름`);
    }
  }
  return problems;
}

export function assertManifestMatches(manifest: SplitManifest, dataset: Dataset): void {
  const problems = manifestMismatches(manifest, dataset);
  if (problems.length > 0) {
    throw new DatasetVersionError(`평가셋 버전 불일치 (${manifest.version}): ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? ` 외 ${problems.length - 5}건` : ''}`);
  }
}
