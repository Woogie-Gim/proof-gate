import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { ClaimRevalidationService } from './claim-revalidation';
import { ReviewController } from './review.controller';
import { ReviewService } from './review.service';

@Module({
  imports: [AuditModule],
  controllers: [ReviewController],
  providers: [ReviewService, ClaimRevalidationService],
})
export class ReviewModule {}
