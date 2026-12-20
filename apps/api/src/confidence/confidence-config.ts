import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { fieldFormatSchema } from './format-check';

// apps/api/config/confidence.json 형식, 신뢰도 결합 설정 (SPEC 7.5)
export const confidenceConfigSchema = z.object({
  version: z.string().min(1),
  formats: z.array(fieldFormatSchema),
});

export type ConfidenceConfig = z.infer<typeof confidenceConfigSchema>;

// 설정 파일 경로는 apps/api 기준 상대 경로 또는 절대 경로
export function loadConfidenceConfig(path: string): ConfidenceConfig {
  const raw: unknown = JSON.parse(readFileSync(resolve(path), 'utf8'));
  const parsed = confidenceConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`신뢰도 설정 파일 검증 실패 (${path})\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
