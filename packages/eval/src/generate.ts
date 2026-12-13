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
import {
  type ClaimCase,
  type InjectableRule,
  type Injected,
  diverseNormal,
  duplicateKey,
  inject,
  injectExpansion,
  normalCase,
  normalVariantFor,
  toDocuments,
} from './scenarios.js';

// 시드로 청구 세트와 정답 라벨 생성, 파일 입출력 없는 순수 함수 (렌더러와 평가 스크립트가 재사용)

export interface Dataset {
  manifest: DatasetManifest;
  sets: ClaimSetLabel[];
}

const MAX_UNIQUE_ATTEMPTS = 100;

// 배치별 개수와 세트 생성 방식
interface Batch {
  normalCount: number;
  perViolationCount: number;
  rngFor: (scenario: Scenario, ordinal: number) => Rng;
  makeNormal: (rng: Rng, ordinal: number) => Injected;
  makeViolation: (rule: InjectableRule, rng: Rng, ordinal: number) => Injected;
}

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

  // R-03 외 세트가 우연히 중복 키를 갖지 않도록 재생성
  const unique = (make: () => Injected): Injected => {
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

  const plain = (claimCase: ClaimCase): Injected => ({ claimCase, variant: null });

  const batches: Batch[] = [
    {
      // 1차 배치: 시드, 시나리오, 순번 파생, 다른 시나리오 개수를 바꿔도 세트 내용 유지
      normalCount: config.normalCount,
      perViolationCount: config.perViolationCount,
      rngFor: (scenario, ordinal) => createRng(deriveSeed(config.seed, scenario, ordinal)),
      makeNormal: (rng) => plain(normalCase(rng, config)),
      makeViolation: (rule, rng) => inject(rule, normalCase(rng, config), rng, config),
    },
    {
      // 2차 배치: 난수 이름 공간을 분리해 1차 배치 결과를 바꾸지 않음
      normalCount: config.expansion.normalCount,
      perViolationCount: config.expansion.perViolationCount,
      rngFor: (scenario, ordinal) => createRng(deriveSeed(config.seed, 'b2', scenario, ordinal)),
      makeNormal: (rng, ordinal) => {
        const variant = normalVariantFor(ordinal);
        return variant === null
          ? plain(normalCase(rng, config))
          : { claimCase: diverseNormal(variant, rng, config), variant };
      },
      makeViolation: (rule, rng, ordinal) => injectExpansion(rule, normalCase(rng, config), rng, config, ordinal),
    },
  ];

  for (const batch of batches) {
    for (let ordinal = 0; ordinal < batch.normalCount; ordinal += 1) {
      const rng = batch.rngFor('NORMAL', ordinal);
      const setId = nextSetId();
      const { claimCase, variant } = unique(() => batch.makeNormal(rng, ordinal));
      const label: ClaimSetLabel = {
        setId,
        scenario: 'NORMAL',
        variant,
        documents: toDocuments(setId, claimCase),
        expected: { violations: [], route: 'AUTO_APPROVED', duplicateOf: null },
      };
      normals.push(label);
      sets.push(label);
    }

    for (const rule of RULE_IDS) {
      for (let ordinal = 0; ordinal < batch.perViolationCount; ordinal += 1) {
        const rng = batch.rngFor(rule, ordinal);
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

        const { claimCase, variant } = unique(() => batch.makeViolation(rule, rng, ordinal));
        sets.push({
          setId,
          scenario: rule,
          variant,
          documents: toDocuments(setId, claimCase),
          expected: { violations: [rule], route: 'NEEDS_REVIEW', duplicateOf: null },
        });
      }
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
