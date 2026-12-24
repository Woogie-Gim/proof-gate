import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { type AuthUser, CurrentUser, Roles } from '../auth/access';
import { parseInput } from '../common/parse-input';
import {
  acknowledgeInputSchema,
  approveInputSchema,
  correctInputSchema,
  listQuerySchema,
  rejectInputSchema,
  type ReviewChangeResult,
  ReviewService,
  type ReviewTaskDetail,
  type ReviewTaskSummary,
} from './review.service';

// 검수자 전용 경로
@Roles('REVIEWER')
@Controller('review/tasks')
export class ReviewController {
  constructor(private readonly review: ReviewService) {}

  @Get()
  list(@Query() query: unknown): Promise<{ total: number; items: ReviewTaskSummary[] }> {
    return this.review.list(parseInput(listQuerySchema, query));
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthUser): Promise<ReviewTaskDetail> {
    return this.review.get(id, user);
  }

  @Post(':id/corrections')
  @HttpCode(200)
  correct(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown, @CurrentUser() user: AuthUser): Promise<ReviewChangeResult> {
    return this.review.correct(id, parseInput(correctInputSchema, body), user);
  }

  @Post(':id/acknowledgements')
  @HttpCode(200)
  acknowledge(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown, @CurrentUser() user: AuthUser): Promise<ReviewChangeResult> {
    return this.review.acknowledge(id, parseInput(acknowledgeInputSchema, body), user);
  }

  @Post(':id/approve')
  @HttpCode(200)
  approve(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown, @CurrentUser() user: AuthUser): Promise<ReviewChangeResult> {
    return this.review.approve(id, parseInput(approveInputSchema, body), user);
  }

  @Post(':id/reject')
  @HttpCode(200)
  reject(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown, @CurrentUser() user: AuthUser): Promise<ReviewChangeResult> {
    return this.review.reject(id, parseInput(rejectInputSchema, body), user);
  }
}
