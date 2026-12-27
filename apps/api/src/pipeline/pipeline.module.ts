import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuditModule } from '../audit/audit.module';
import { ConfidenceModule } from '../confidence/confidence.module';
import type { Env } from '../config/env';
import { LlmModule } from '../llm/llm.module';
import { ClaimPostingService } from '../posting/claim-posting.service';
import { ErpClient } from '../posting/erp-client';
import { PostingSweeperService } from '../posting/posting-sweeper.service';
import { PostingTriggerModule } from '../posting/posting-trigger.module';
import { QualityModule } from '../quality/quality.module';
import { QueueModule } from '../queue/queue.module';
import { PipelineProcessor } from './pipeline.processor';
import { PipelineService } from './pipeline.service';
import { StepRunnerService } from './step-runner.service';

// 워커 전용 파이프라인 모듈, API 프로세스에는 넣지 않음
@Module({
  imports: [QueueModule, LlmModule, AuditModule, QualityModule, ConfidenceModule, PostingTriggerModule],
  providers: [
    StepRunnerService,
    PipelineService,
    PipelineProcessor,
    ClaimPostingService,
    PostingSweeperService,
    // 주소가 없으면 전기 서비스가 호출하지 않음
    { provide: ErpClient, useFactory: (config: ConfigService<Env, true>) => new ErpClient(config.get('ERP_MCP_URL', { infer: true }) ?? ''), inject: [ConfigService] },
  ],
})
export class PipelineModule {}
