import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';
import { PrismaModule } from './prisma/prisma.module';
import { QueueModule } from './queue/queue.module';
import { StorageModule } from './storage/storage.module';
import { PipelineProcessor } from './worker/pipeline.processor';

// 워커 진입점 루트 모듈, HTTP 컨트롤러 없음
@Module({
  imports: [AppConfigModule, PrismaModule, QueueModule, StorageModule],
  providers: [PipelineProcessor],
})
export class WorkerModule {}
