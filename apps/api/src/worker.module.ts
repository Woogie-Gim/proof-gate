import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';
import { PipelineModule } from './pipeline/pipeline.module';
import { PrismaModule } from './prisma/prisma.module';
import { StorageModule } from './storage/storage.module';

// 워커 진입점 루트 모듈, HTTP 컨트롤러 없음
@Module({
  imports: [AppConfigModule, PrismaModule, StorageModule, PipelineModule],
})
export class WorkerModule {}
