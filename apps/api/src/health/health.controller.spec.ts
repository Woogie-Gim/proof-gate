import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../config/env';
import type { PrismaService } from '../prisma/prisma.service';
import { HealthController } from './health.controller';

// DB 없이 동작하도록 ConfigService와 PrismaService를 대역으로 대체
function setup(ping: () => Promise<number>) {
  const config = { get: () => true } as unknown as ConfigService<Env, true>;
  const prisma = { ping: vi.fn(ping) } as unknown as PrismaService;
  return new HealthController(config, prisma);
}

describe('HealthController', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('DB 응답 시 ok와 지연 시간 반환', async () => {
    const controller = setup(() => Promise.resolve(12));

    await expect(controller.check()).resolves.toMatchObject({
      status: 'ok',
      mockLlm: true,
      checks: { db: { status: 'up', latencyMs: 12 } },
    });
  });

  it('DB 장애 시 503 예외와 down 상태 반환, 오류 상세는 응답에 미포함', async () => {
    const controller = setup(() => Promise.reject(new Error('Connection terminated unexpectedly')));

    const error: unknown = await controller.check().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    const response = (error as ServiceUnavailableException).getResponse();
    expect(response).toMatchObject({ status: 'error', checks: { db: { status: 'down' } } });
    expect(JSON.stringify(response)).not.toContain('Connection terminated');
  });
});
