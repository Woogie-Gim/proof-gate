import { S3Client } from '@aws-sdk/client-s3';
import { Global, Inject, Module, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { S3_CLIENT } from './storage.constants';
import { StorageService } from './storage.service';

// env 기반 S3Client 생성, 루트 모듈에서 한 번 import하면 StorageService 전역 주입 가능
export function createS3Client(config: ConfigService<Env, true>): S3Client {
  return new S3Client({
    endpoint: config.get('S3_ENDPOINT', { infer: true }),
    region: config.get('S3_REGION', { infer: true }),
    forcePathStyle: config.get('S3_FORCE_PATH_STYLE', { infer: true }),
    credentials: {
      accessKeyId: config.get('S3_ACCESS_KEY', { infer: true }),
      secretAccessKey: config.get('S3_SECRET_KEY', { infer: true }),
    },
  });
}

@Global()
@Module({
  providers: [
    { provide: S3_CLIENT, useFactory: createS3Client, inject: [ConfigService] },
    StorageService,
  ],
  exports: [StorageService],
})
export class StorageModule implements OnModuleDestroy {
  constructor(@Inject(S3_CLIENT) private readonly client: S3Client) {}

  // 종료 시 HTTP 커넥션 풀 정리
  onModuleDestroy(): void {
    this.client.destroy();
  }
}
