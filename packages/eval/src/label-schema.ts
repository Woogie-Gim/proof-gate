import { extractedDocumentSchema } from '@proofgate/schema';
import { z } from 'zod';
import { generatorConfigSchema } from './config.js';

// 합성 청구 세트 정답 라벨, SPEC 6.2 시나리오 기준

export const RULE_IDS = ['R-01', 'R-02', 'R-03', 'R-04', 'R-05', 'R-06', 'R-07', 'R-08', 'R-09'] as const;
export const SCENARIOS = ['NORMAL', ...RULE_IDS] as const;
export const ROUTES = ['AUTO_APPROVED', 'NEEDS_REVIEW'] as const;

export const ruleIdSchema = z.enum(RULE_IDS);
export const scenarioSchema = z.enum(SCENARIOS);

// 정답 값에는 null이 없어야 함, null은 모델이 읽지 못한 값에만 사용
function containsNull(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(containsNull);
  }
  if (typeof value === 'object') {
    return Object.values(value).some(containsNull);
  }
  return false;
}

export const labeledDocumentSchema = z.object({
  docId: z.string().min(1),
  fields: extractedDocumentSchema.refine((fields) => !containsNull(fields), '정답 라벨에 null 필드'),
});

export const claimSetLabelSchema = z
  .object({
    setId: z.string().regex(/^set-\d{4}$/),
    scenario: scenarioSchema,
    // 같은 시나리오 안의 세부 유형, 예: R-02의 MISSING_RECEIPT
    variant: z.string().min(1).nullable(),
    documents: z.array(labeledDocumentSchema).min(1),
    expected: z.object({
      violations: z.array(ruleIdSchema),
      // 추출이 정답과 같다고 가정한 규칙 기준 기대 분기
      route: z.enum(ROUTES),
      duplicateOf: z.string().regex(/^set-\d{4}$/).nullable(),
    }),
  })
  .superRefine((label, ctx) => {
    const { scenario, expected, documents } = label;
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });

    if (scenario === 'NORMAL') {
      if (expected.violations.length > 0 || expected.route !== 'AUTO_APPROVED') {
        issue('NORMAL은 위반 없이 AUTO_APPROVED');
      }
    } else if (expected.violations.length !== 1 || expected.violations[0] !== scenario || expected.route !== 'NEEDS_REVIEW') {
      issue(`${scenario} 세트는 ${scenario} 하나만 위반하고 NEEDS_REVIEW`);
    }

    if ((scenario === 'R-03') !== (expected.duplicateOf !== null)) {
      issue('duplicateOf는 R-03 세트에만 기록');
    }

    const docIds = documents.map((doc) => doc.docId);
    const types = documents.map((doc) => doc.fields.type);
    if (new Set(docIds).size !== docIds.length || new Set(types).size !== types.length) {
      issue('세트 안에서 docId와 문서 유형은 중복 불가');
    }
  });

// 재생성에 필요한 설정 전체와 시나리오별 개수
export const datasetManifestSchema = z.object({
  config: generatorConfigSchema,
  setCount: z.int().nonnegative(),
  scenarioCounts: z.record(scenarioSchema, z.int().nonnegative()),
});

export type RuleId = z.infer<typeof ruleIdSchema>;
export type Scenario = z.infer<typeof scenarioSchema>;
export type LabeledDocument = z.infer<typeof labeledDocumentSchema>;
export type ClaimSetLabel = z.infer<typeof claimSetLabelSchema>;
export type DatasetManifest = z.infer<typeof datasetManifestSchema>;
