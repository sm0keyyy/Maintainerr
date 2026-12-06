import {
  ReviewApprovalResult,
  ReviewPendingItem,
  reviewDeleteNowSchema,
} from '@maintainerr/contracts';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseBoolPipe,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ZodValidationPipe } from 'nestjs-zod';
import { z } from 'zod';
import { ReviewDeletionJobService } from './review-deletion-job.service';
import { ReviewLeavingSoonService } from './review-leaving-soon.service';

/**
 * Approved review titles still waiting in Plex "Leaving soon": those approved
 * before approval deleted at once. The list shows pending titles (all
 * statuses with `all=true`); cancel pulls a pending title back; delete-now
 * deletes the listed pending titles permanently, right away.
 */
@Controller('api/review/leaving-soon')
export class ReviewLeavingSoonController {
  constructor(
    private readonly leavingSoon: ReviewLeavingSoonService,
    private readonly deletionJob: ReviewDeletionJobService,
  ) {}

  @Get()
  list(
    @Query('collectionId', new ParseIntPipe({ optional: true }))
    collectionId?: number,
    @Query('all', new ParseBoolPipe({ optional: true })) all?: boolean,
  ): Promise<ReviewPendingItem[]> {
    return this.leavingSoon.list({ collectionId, all });
  }

  @Post('/delete-now')
  deleteNow(
    @Body(new ZodValidationPipe(reviewDeleteNowSchema))
    request: z.infer<typeof reviewDeleteNowSchema>,
  ): Promise<ReviewApprovalResult> {
    return this.deletionJob.deletePendingNow(request.ids);
  }

  @Post('/:id/cancel')
  cancel(@Param('id', ParseIntPipe) id: number): Promise<ReviewPendingItem> {
    return this.leavingSoon.cancel(id);
  }
}
