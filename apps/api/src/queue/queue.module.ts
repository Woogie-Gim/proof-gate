import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RedisOptions } from 'bullmq';
import type { Env } from '../config/env';
import { PipelineQueueService } from './pipeline-queue.service';
import { PIPELINE_QUEUE } from './queue.constants';

// redis://user:pass@host:port/db 형식을 ioredis 옵션으로 변환
export function toRedisOptions(redisUrl: string): RedisOptions {
  const url = new URL(redisUrl);
  const db = url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0;
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    username: url.username || undefined,
    password: url.password || undefined,
    db,
  };
}

// Redis 연결, 파이프라인 큐 등록과 단계 잡 등록 서비스
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: toRedisOptions(config.get('REDIS_URL', { infer: true })),
      }),
    }),
    BullModule.registerQueue({ name: PIPELINE_QUEUE }),
  ],
  providers: [PipelineQueueService],
  exports: [BullModule, PipelineQueueService],
})
export class QueueModule {}
