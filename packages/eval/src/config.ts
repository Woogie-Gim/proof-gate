import { isoDateSchema } from '@proofgate/schema';
import { z } from 'zod';
import { MIN_AUTO_APPROVE_LIMIT } from './scenarios.js';

// 합성 생성기 설정, 규칙 파라미터 기본값은 SPEC 4절 가안
export const generatorConfigSchema = z.object({
  seed: z.int().nonnegative(),
  // 현재 시각 대신 쓰는 기준일, 청구일은 기준일 이전 90일 안에서 생성
  referenceDate: isoDateSchema.default('2026-11-30'),
  // R-04 청구 기한(년)
  claimDeadlineYears: z.int().positive().default(3),
  // R-05 자동 승인 한도(원)
  autoApproveLimit: z.int().positive().default(1_000_000),
  // 1차 배치 개수
  normalCount: z.int().nonnegative().default(20),
  perViolationCount: z.int().nonnegative().default(3),
  // 1차 배치 뒤에 덧붙이는 2차 배치, 경계와 다양성 변형 포함 (SPEC 6.2, 6.8)
  expansion: z
    .object({
      normalCount: z.int().nonnegative(),
      perViolationCount: z.int().nonnegative(),
    })
    .default({ normalCount: 130, perViolationCount: 7 }),
}).refine((config) => config.perViolationCount === 0 || config.normalCount > 0, {
  message: 'R-03 중복 세트는 원본이 될 정상 세트가 1개 이상 필요',
  path: ['normalCount'],
}).refine((config) => config.expansion.perViolationCount === 0 || config.normalCount + config.expansion.normalCount > 0, {
  message: '2차 배치 R-03 세트도 원본이 될 정상 세트가 1개 이상 필요',
  path: ['expansion', 'normalCount'],
}).refine((config) => config.autoApproveLimit >= MIN_AUTO_APPROVE_LIMIT, {
  message: `정상 세트와 R-01 세트가 한도를 넘지 않도록 ${MIN_AUTO_APPROVE_LIMIT}원 이상 필요`,
  path: ['autoApproveLimit'],
});

export type GeneratorConfigInput = z.input<typeof generatorConfigSchema>;
export type GeneratorConfig = z.output<typeof generatorConfigSchema>;
