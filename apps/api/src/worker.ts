import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from './prisma/prisma.service';
import { WorkerModule } from './worker.module';

// HTTP 없이 DI 컨텍스트만 기동, BullMQ 워커가 프로세스 유지
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();

  // DB 없이는 단계를 실행할 수 없으므로 기동 시 확인 후 실패하면 종료
  try {
    const latencyMs = await app.get(PrismaService).ping();
    Logger.log(`DB 연결 확인 (${latencyMs}ms)`, 'Bootstrap');
  } catch (error) {
    Logger.error(`DB 연결 실패: ${error instanceof Error ? error.message : String(error)}`, 'Bootstrap');
    await app.close();
    process.exit(1);
  }

  Logger.log('Worker started', 'Bootstrap');
}

void bootstrap();
