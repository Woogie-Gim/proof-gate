import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { AppConfigModule } from './config/config.module';
import { DocumentsModule } from './documents/documents.module';
import { HealthController } from './health/health.controller';
import { PrismaModule } from './prisma/prisma.module';
import { ReviewModule } from './review/review.module';
import { StorageModule } from './storage/storage.module';

// HTTP 진입점 루트 모듈
@Module({
  imports: [AppConfigModule, PrismaModule, StorageModule, AuthModule, DocumentsModule, ReviewModule],
  controllers: [HealthController],
})
export class AppModule {}
