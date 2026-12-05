import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Env } from '../config/env';
import { PrismaClient } from '../generated/prisma/client';

// 접속 실패를 빠르게 드러내기 위한 pg 풀 연결 대기 상한
const CONNECTION_TIMEOUT_MS = 3000;

// API와 워커가 공유하는 Prisma 클라이언트, 연결은 첫 쿼리 시점에 맺음
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(config: ConfigService<Env, true>) {
    super({
      adapter: new PrismaPg({
        connectionString: config.get('DATABASE_URL', { infer: true }),
        connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      }),
    });
  }

  // enableShutdownHooks 신호 수신 시 풀 연결 종료
  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
    this.logger.log('DB 연결 종료');
  }

  // 헬스체크용 SELECT 1, 소요 시간(ms) 반환
  async ping(): Promise<number> {
    const started = performance.now();
    await this.$queryRaw`SELECT 1`;
    return Math.round(performance.now() - started);
  }
}
