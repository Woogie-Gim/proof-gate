import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { fieldFormatSchema } from './format-check';

// 필드군, 품질 감점 가중치와 상한을 따로 두는 단위 (SPEC 7.5)
export const FIELD_GROUPS = ['name', 'items', 'account', 'numeric'] as const;
export type FieldGroup = (typeof FIELD_GROUPS)[number];

const unit = z.number().min(0).max(1);
const perGroup = z.object({ name: unit, items: unit, account: unit, numeric: unit });

// apps/api/config/confidence.json 형식, 신뢰도 결합 설정
export const confidenceConfigSchema = z.object({
  version: z.string().min(1),
  // 필드 이름별 필드군, 없으면 defaultGroup
  fieldGroups: z.record(z.string(), z.enum(FIELD_GROUPS)),
  defaultGroup: z.enum(FIELD_GROUPS),
  // c = base x (1 - w x (1 - q))의 w, 근거별
  qualityWeights: z.object({ agree: perGroup, adopted: perGroup }),
  // 불량 이미지 판정 채택 필드의 상한, 임계값보다 작아야 의미가 있음
  poorAdoptedCap: perGroup,
  // 불량 이미지 일치 필드의 상한, 기본 없음(1과 같음). 곡선 비교의 엄격 변형용
  poorAgreeCap: perGroup.optional(),
  // d = min(c) x (1 - wDoc x (1 - q))의 wDoc
  documentQualityWeight: unit,
  formats: z.array(fieldFormatSchema),
  basis: z.string().optional(),
});

export type ConfidenceConfig = z.infer<typeof confidenceConfigSchema>;

export function fieldGroupOf(field: string, config: Pick<ConfidenceConfig, 'fieldGroups' | 'defaultGroup'>): FieldGroup {
  return config.fieldGroups[field] ?? config.defaultGroup;
}

// 상한이 임계값 이상인 필드군, 비어 있지 않으면 불량 이미지 채택이 임계값을 넘을 수 있음
export function capsNotBelow(config: Pick<ConfidenceConfig, 'poorAdoptedCap'>, threshold: number): FieldGroup[] {
  return FIELD_GROUPS.filter((group) => config.poorAdoptedCap[group] >= threshold);
}

// 설정 파일 경로는 apps/api 기준 상대 경로 또는 절대 경로
export function loadConfidenceConfig(path: string): ConfidenceConfig {
  const raw: unknown = JSON.parse(readFileSync(resolve(path), 'utf8'));
  const parsed = confidenceConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`신뢰도 설정 파일 검증 실패 (${path})\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
