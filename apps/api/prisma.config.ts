import { config } from 'dotenv';
import { defineConfig, env } from 'prisma/config';

// Nest ConfigModule과 같은 순서로 루트 .env 우선, apps/api/.env 보조 로드
config({ path: ['../../.env', '.env'], quiet: true });

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: env('DATABASE_URL'),
  },
});
