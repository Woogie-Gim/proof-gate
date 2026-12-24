import { PrismaPg } from '@prisma/adapter-pg';
import { config } from 'dotenv';
import { z } from 'zod';
import { hashPassword } from '../src/auth/password';
import { PrismaClient } from '../src/generated/prisma/client';

// 개발용 역할별 계정 생성, 다시 실행하면 비밀번호와 역할을 .env 기준으로 갱신

config({ path: ['../../.env', '.env'], quiet: true });

const passwordSchema = z.string().min(12, '12자 이상 필요');
const seedEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test']).default('development'),
  DATABASE_URL: z.url().refine((url) => ['localhost', '127.0.0.1'].includes(new URL(url).hostname), '로컬 DB에서만 실행'),
  SEED_UPLOADER_PASSWORD: passwordSchema,
  SEED_REVIEWER_PASSWORD: passwordSchema,
  SEED_ADMIN_PASSWORD: passwordSchema,
});

async function main(): Promise<void> {
  const parsed = seedEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(`시드 계정 환경변수 확인 필요\n${z.prettifyError(parsed.error)}`);
  }
  const env = parsed.data;
  const accounts = [
    { loginId: 'uploader', name: '개발 업로더', role: 'UPLOADER', password: env.SEED_UPLOADER_PASSWORD },
    { loginId: 'reviewer', name: '개발 검수자', role: 'REVIEWER', password: env.SEED_REVIEWER_PASSWORD },
    { loginId: 'admin', name: '개발 관리자', role: 'ADMIN', password: env.SEED_ADMIN_PASSWORD },
  ] as const;

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
  try {
    for (const { loginId, name, role, password } of accounts) {
      const data = { name, role, passwordHash: await hashPassword(password) };
      await prisma.user.upsert({ where: { loginId }, create: { loginId, ...data }, update: data });
      console.log(`시드 계정: ${loginId} (${role})`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
