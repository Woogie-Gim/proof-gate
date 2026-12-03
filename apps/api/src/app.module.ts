import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';
import { HealthController } from './health/health.controller';

// HTTP 진입점 루트 모듈
@Module({
  imports: [AppConfigModule],
  controllers: [HealthController],
})
export class AppModule {}
