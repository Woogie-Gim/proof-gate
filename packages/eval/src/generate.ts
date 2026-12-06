import { type GeneratorConfig, type GeneratorConfigInput, generatorConfigSchema } from './config.js';
import {
  type ClaimSetLabel,
  type DatasetManifest,
  RULE_IDS,
  SCENARIOS,
  type Scenario,
  claimSetLabelSchema,
  datasetManifestSchema,
} from './label-schema.js';
import { createRng, deriveSeed, type Rng } from './random.js';
import { type ClaimCase, duplicateKey, inject, normalCase, toDocuments } from './scenarios.js';

// 시드로 청구 세트와 정답 라벨 생성, 파일 입출력 없는 순수 함수 (렌더러와 평가 스크립트가 재사용)

export interface Dataset {
  manifest: DatasetManifest;
  sets: ClaimSetLabel[];
}

const MAX_UNIQUE_ATTEMPTS = 100;

export function generateDataset(input: GeneratorConfigInput): Dataset {
  const config: GeneratorConfig = generatorConfigSchema.parse(input);
  const sets: ClaimSetLabel[] = [];
  const normals: ClaimSetLabel[] = [];
  const seenKeys = new Set<string>();
  let index = 0;

  const nextSetId = () => {
    index += 1;
    return `set-${String(index).padStart(4, '0')}`;
  };

  // 시나리오와 순번으로 난수열 파생, 다른 시나리오 개수를 바꿔도 세트 내용 유지
  const rngFor = (scenario: Scenario, ordinal: number): Rng => createRng(deriveSeed(config.seed, scenario, ordinal));

  // R-03 외 세트가 우연히 중복 키를 갖지 않도록 재생성
  const unique = <T extends { claimCase: ClaimCase }>(make: () => T): T => {
    for (let attempt = 0; attempt < MAX_UNIQUE_ATTEMPTS; attempt += 1) {
      const result = make();
      const key = duplicateKey(result.claimCase);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        return result;
      }
    }
    throw new Error(`중복 없는 세트 생성 실패 (seed ${config.seed})`);
  };

  for (let ordinal = 0; ordinal < config.normalCount; ordinal += 1) {
    const rng = rngFor('NORMAL', ordinal);
    const setId = nextSetId();
    const label: ClaimSetLabel = {
      setId,
      scenario: 'NORMAL',
      variant: null,
      documents: toDocuments(setId, unique(() => ({ claimCase: normalCase(rng, config) })).claimCase),
      expected: { violations: [], route: 'AUTO_APPROVED', duplicateOf: null },
    };
    normals.push(label);
    sets.push(label);
  }

  for (const rule of RULE_IDS) {
    for (let ordinal = 0; ordinal < config.perViolationCount; ordinal += 1) {
      const rng = rngFor(rule, ordinal);
      const setId = nextSetId();

      if (rule === 'R-03') {
        // 앞선 정상 세트의 서류 내용을 그대로 다시 청구
        const original = rng.pick(normals);
        sets.push({
          setId,
          scenario: rule,
          variant: null,
          documents: original.documents.map((doc) => ({
            docId: doc.docId.replace(original.setId, setId),
            fields: structuredClone(doc.fields),
          })),
          expected: { violations: [rule], route: 'NEEDS_REVIEW', duplicateOf: original.setId },
        });
        continue;
      }

      const { claimCase, variant } = unique(() => inject(rule, normalCase(rng, config), rng, config));
      sets.push({
        setId,
        scenario: rule,
        variant,
        documents: toDocuments(setId, claimCase),
        expected: { violations: [rule], route: 'NEEDS_REVIEW', duplicateOf: null },
      });
    }
  }

  const scenarioCounts = Object.fromEntries(
    SCENARIOS.map((scenario) => [scenario, sets.filter((set) => set.scenario === scenario).length]),
  ) as Record<Scenario, number>;

  return {
    manifest: datasetManifestSchema.parse({ config, setCount: sets.length, scenarioCounts }),
    sets: sets.map((set) => claimSetLabelSchema.parse(set)),
  };
}
