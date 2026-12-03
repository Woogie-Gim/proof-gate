import { Controller, Get } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';

export interface HealthResponse {
  status: 'ok';
  mockLlm: boolean;
  uptimeSec: number;
}

// 프로세스 생존 여부와 실행 모드 응답
@Controller('health')
export class HealthController {
  constructor(private readonly config: ConfigService<Env, true>) {}

  @Get()
  check(): HealthResponse {
    return {
      status: 'ok',
      mockLlm: this.config.get('MOCK_LLM', { infer: true }),
      uptimeSec: Math.round(process.uptime()),
    };
  }
}
