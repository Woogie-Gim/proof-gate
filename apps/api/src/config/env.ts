import { z } from 'zod';
import { CONFIDENCE_PRESETS, DEFAULT_CONFIDENCE_PRESET } from '../confidence/confidence-presets';

// 0 이상 1 이하 비율
const rateSchema = z.coerce.number().min(0).max(1).default(0);

// .env.example 키 기준 환경변수 스키마
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  // 스킴 누락(localhost:18333)을 기동 시점에 거부하도록 http, https만 허용
  S3_ENDPOINT: z.url({ protocol: /^https?$/ }),
  S3_REGION: z.string().min(1).default('us-east-1'),
  // 로컬 SeaweedFS는 endpoint/bucket/key 경로 방식, 프로덕션 S3는 false
  S3_FORCE_PATH_STYLE: z.stringbool().default(true),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  // API 토큰 서명 키, 빈 문자열은 미설정이며 API만 필수 (SPEC 7.11)
  AUTH_JWT_SECRET: z.preprocess((value) => (value === '' ? undefined : value), z.string().min(32).optional()),
  AUTH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(28_800),
  // 모의 응답 기본값 true, 실모델은 명시적으로 false 지정
  MOCK_LLM: z.stringbool().default(true),
  ANTHROPIC_API_KEY: z.string().optional(),
  // 모델 ID와 단가 설정 파일(apps/api 기준), 모델 ID 환경변수가 비어 있으면 파일 기본값
  LLM_CONFIG_PATH: z.string().min(1).default('config/llm.json'),
  // 이미지 품질 지표 정규화와 등급 경계 설정 파일(apps/api 기준), SPEC 7.10
  QUALITY_CONFIG_PATH: z.string().min(1).default('config/quality.json'),
  // 연속 신뢰도 결합 가중치, 상한, 형식 검사 설정 파일(apps/api 기준), SPEC 7.5
  CONFIDENCE_CONFIG_PATH: z.string().min(1).default('config/confidence.json'),
  // 신뢰도 구성, C 판정+품질+형식이 기본이고 A, B는 비교용 (SPEC 7.5)
  CONFIDENCE_PRESET: z.enum(CONFIDENCE_PRESETS).default(DEFAULT_CONFIDENCE_PRESET),
  LLM_MODEL_SMALL: z.string().optional().transform((value) => value || undefined),
  LLM_MODEL_LARGE: z.string().optional().transform((value) => value || undefined),
  // 모델 입력 이미지 긴 변 상한(px), 바꾸면 프롬프트 버전을 올림 (SPEC 7.2)
  LLM_IMAGE_MAX_EDGE: z.coerce.number().int().min(200).max(2576).default(1500),
  // 월 비용 상한(USD, UTC 월 기준), 호출 전 확인
  LLM_MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().default(5),
  // 429, 5xx, 연결 오류 백오프 재시도 횟수
  LLM_API_MAX_RETRIES: z.coerce.number().int().min(0).max(8).default(3),
  // 수동 평가 1회 비용 상한(USD)
  EVAL_RUN_BUDGET_USD: z.coerce.number().nonnegative().default(0.3),
  // 모의 제공자가 파일 해시로 정답 라벨을 찾는 픽스처 인덱스 JSON 경로
  // 빈 문자열은 미설정으로 취급
  MOCK_FIXTURES_PATH: z.string().optional().transform((value) => value || undefined),
  // 모의 오류 주입 시드와 종류별 비율, SPEC 7.3
  MOCK_ERROR_SEED: z.coerce.number().int().nonnegative().default(42),
  MOCK_ERROR_RATE_VALUE_CHANGE: rateSchema,
  MOCK_ERROR_RATE_NULL_FIELD: rateSchema,
  MOCK_ERROR_RATE_FORMAT: rateSchema,
  MOCK_ERROR_RATE_RUN_MISMATCH: rateSchema,
  MOCK_ERROR_RATE_MISCLASSIFY: rateSchema,
  // 주면 종류별 비율 대신 프로필의 단계별 비율과 변형 사용, 빈 문자열은 미설정 (SPEC 7.3)
  MOCK_INJECTION_PROFILE: z.preprocess((value) => (value === '' ? undefined : value), z.enum(['realistic', 'uniform', 'stress']).optional()),
  // settings.confidence_threshold가 없을 때 쓰는 문서 신뢰도 임계값
  CONFIDENCE_THRESHOLD_DEFAULT: z.coerce.number().min(0).max(1).default(0.8),
  // 회차 불일치 필드 대형 모델 판정 사용 여부와 채택 필드 신뢰도 (SPEC 7.5)
  JUDGE_ENABLED: z.stringbool().default(true),
  JUDGE_ADOPTED_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.9),
  // 모의 대형 모델 판정 오답 비율, 가정값 (SPEC 7.3)
  MOCK_JUDGE_ERROR_RATE: z.coerce.number().min(0).max(1).default(0.1),
  // 모의 ERP MCP 서버 주소, 빈 문자열은 미설정이며 승인된 청구를 전기하지 않음 (SPEC 7.12)
  ERP_MCP_URL: z.preprocess((value) => (value === '' ? undefined : value), z.url({ protocol: /^https?$/ }).optional()),
  // R-04 청구 기한(년)과 R-05 자동 승인 한도(원), SPEC 4.1 가안
  RULE_CLAIM_DEADLINE_YEARS: z.coerce.number().int().positive().default(3),
  RULE_AUTO_APPROVE_LIMIT_KRW: z.coerce.number().int().positive().default(1_000_000),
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
