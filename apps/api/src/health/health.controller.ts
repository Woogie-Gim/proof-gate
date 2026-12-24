import { Controller, Get, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Public } from '../auth/access';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';

export type DbCheck = { status: 'up'; latencyMs: number } | { status: 'down' };

export interface HealthResponse {
  status: 'ok' | 'error';
  mockLlm: boolean;
  uptimeSec: number;
  checks: { db: DbCheck };
}

// 프로세스 생존, 실행 모드, DB 연결 상태 응답. DB 장애 시 503
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
  ) {}

  @Public()
  @Get()
  async check(): Promise<HealthResponse> {
    const db = await this.checkDb();
    const body: HealthResponse = {
      status: db.status === 'up' ? 'ok' : 'error',
      mockLlm: this.config.get('MOCK_LLM', { infer: true }),
      uptimeSec: Math.round(process.uptime()),
      checks: { db },
    };
    if (body.status === 'error') {
      throw new ServiceUnavailableException(body);
    }
    return body;
  }

  // 오류 상세는 응답에 노출하지 않고 로그로만 남김
  private async checkDb(): Promise<DbCheck> {
    try {
      return { status: 'up', latencyMs: await this.prisma.ping() };
    } catch (error) {
      this.logger.error(`DB 확인 실패: ${error instanceof Error ? error.message : String(error)}`);
      return { status: 'down' };
    }
  }
}
