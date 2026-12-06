import { z } from 'zod';

// .env.example 키 기준 환경변수 스키마
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  // 스킴 누락(localhost:8333)을 기동 시점에 거부하도록 http, https만 허용
  S3_ENDPOINT: z.url({ protocol: /^https?$/ }),
  S3_REGION: z.string().min(1).default('us-east-1'),
  // 로컬 SeaweedFS는 endpoint/bucket/key 경로 방식, 프로덕션 S3는 false
  S3_FORCE_PATH_STYLE: z.stringbool().default(true),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  // 모의 응답 기본값 true, 실모델은 명시적으로 false 지정
  MOCK_LLM: z.stringbool().default(true),
  ANTHROPIC_API_KEY: z.string().optional(),
}).refine((env) => env.MOCK_LLM || Boolean(env.ANTHROPIC_API_KEY), {
  message: 'MOCK_LLM=false이면 ANTHROPIC_API_KEY 필요',
  path: ['ANTHROPIC_API_KEY'],
});

export type Env = z.infer<typeof envSchema>;

// ConfigModule validate 훅, 실패 시 누락 키 목록과 함께 기동 중단
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`환경변수 검증 실패\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
