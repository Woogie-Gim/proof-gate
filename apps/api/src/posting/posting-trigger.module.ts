import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { PostingTriggerService } from './posting-trigger.service';

// POST 잡 등록만 제공, API와 워커 공용
@Module({
  imports: [QueueModule],
  providers: [PostingTriggerService],
  exports: [PostingTriggerService],
})
export class PostingTriggerModule {}
