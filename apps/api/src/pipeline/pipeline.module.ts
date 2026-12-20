import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { ConfidenceModule } from '../confidence/confidence.module';
import { LlmModule } from '../llm/llm.module';
import { QualityModule } from '../quality/quality.module';
import { QueueModule } from '../queue/queue.module';
import { PipelineProcessor } from './pipeline.processor';
import { PipelineService } from './pipeline.service';
import { StepRunnerService } from './step-runner.service';

// 워커 전용 파이프라인 모듈, API 프로세스에는 넣지 않음
@Module({
  imports: [QueueModule, LlmModule, AuditModule, QualityModule, ConfidenceModule],
  providers: [StepRunnerService, PipelineService, PipelineProcessor],
})
export class PipelineModule {}
