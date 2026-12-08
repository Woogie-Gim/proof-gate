import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';
import { DocumentsModule } from './documents/documents.module';
import { HealthController } from './health/health.controller';
import { PrismaModule } from './prisma/prisma.module';
import { StorageModule } from './storage/storage.module';

// HTTP 진입점 루트 모듈
@Module({
  imports: [AppConfigModule, PrismaModule, StorageModule, DocumentsModule],
  controllers: [HealthController],
})
export class AppModule {}
