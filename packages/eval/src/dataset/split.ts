import { z } from 'zod';
import { type ClaimSetLabel, RULE_IDS, type Scenario } from '../label-schema.js';
import { deriveSeed } from '../random.js';

// 세트 단위 층화 분할 (SPEC 6.8), 라벨과 분할 설정만의 순수 함수

export const SPLITS = ['dev', 'holdout'] as const;
export const splitNameSchema = z.enum(SPLITS);
export type SplitName = z.infer<typeof splitNameSchema>;

export const splitConfigSchema = z.object({
  seed: z.int().nonnegative(),
  holdoutRatio: z.number().gt(0).lt(1).default(0.3),
  // 규칙별 최소 세트 수
  minHoldout: z.int().nonnegative().default(3),
  minDev: z.int().nonnegative().default(5),
});
export type SplitConfigInput = z.input<typeof splitConfigSchema>;
export type SplitConfig = z.output<typeof splitConfigSchema>;

// R-03 그룹부터 처리해야 원 세트(정상)가 NORMAL 목표에 반영됨
const STRATUM_ORDER: readonly Scenario[] = ['R-03', ...RULE_IDS.filter((rule) => rule !== 'R-03'), 'NORMAL'];

interface Group {
  key: string;
  stratum: Scenario;
  sets: ClaimSetLabel[];
}

// R-03 세트는 원 세트와 한 그룹, 원 세트가 같은 R-03 세트는 모두 같은 그룹
function groupSets(sets: readonly ClaimSetLabel[]): Group[] {
  const groups = new Map<string, ClaimSetLabel[]>();
  for (const set of sets) {
    const key = set.expected.duplicateOf ?? set.setId;
    groups.set(key, [...(groups.get(key) ?? []), set]);
  }
  return [...groups.entries()].map(([key, members]) => ({
    key,
    stratum: members.some((set) => set.scenario === 'R-03') ? 'R-03' : (members[0] as ClaimSetLabel).scenario,
    sets: members,
  }));
}

export class SplitConstraintError extends Error {}

export function assignSplits(sets: readonly ClaimSetLabel[], input: SplitConfigInput): Map<string, SplitName> {
  const config = splitConfigSchema.parse(input);
  const known = new Set(sets.map((set) => set.setId));
  const missing = sets.find((set) => set.expected.duplicateOf !== null && !known.has(set.expected.duplicateOf));
  if (missing !== undefined) {
    throw new SplitConstraintError(`${missing.setId}의 원 세트 ${missing.expected.duplicateOf ?? ''}가 입력에 없음`);
  }

  const totals = new Map<Scenario, number>();
  for (const set of sets) totals.set(set.scenario, (totals.get(set.scenario) ?? 0) + 1);
  const holdoutCounts = new Map<Scenario, number>();
  const assignment = new Map<string, SplitName>();
  const groups = groupSets(sets);

  for (const stratum of STRATUM_ORDER) {
    const total = totals.get(stratum) ?? 0;
    const target = Math.max(config.minHoldout, Math.round(total * config.holdoutRatio));
    const ordered = groups
      .filter((group) => group.stratum === stratum)
      .map((group) => ({ group, order: deriveSeed(config.seed, 'split', group.key) }))
      .sort((a, b) => a.order - b.order || a.group.key.localeCompare(b.group.key));

    for (const { group } of ordered) {
      const split: SplitName = (holdoutCounts.get(stratum) ?? 0) < target ? 'holdout' : 'dev';
      for (const set of group.sets) {
        assignment.set(set.setId, split);
        if (split === 'holdout') holdoutCounts.set(set.scenario, (holdoutCounts.get(set.scenario) ?? 0) + 1);
      }
    }
  }

  // 규칙별 양쪽 최소 개수 확인, 개수가 부족한 설정은 평가셋으로 쓰지 않음
  for (const rule of RULE_IDS) {
    const total = totals.get(rule) ?? 0;
    const holdout = holdoutCounts.get(rule) ?? 0;
    if (holdout < config.minHoldout || total - holdout < config.minDev) {
      throw new SplitConstraintError(
        `${rule} 분할 최소 미달: 개발 ${total - holdout} (최소 ${config.minDev}), 홀드아웃 ${holdout} (최소 ${config.minHoldout})`,
      );
    }
  }

  return new Map(sets.map((set) => [set.setId, assignment.get(set.setId) as SplitName]));
}
