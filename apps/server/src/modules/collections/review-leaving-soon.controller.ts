import { ReviewApprovalResult, ReviewPendingItem } from '@maintainerr/contracts';
import {
  Controller,
  Get,
  Param,
  ParseBoolPipe,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ReviewDeletionJobService } from './review-deletion-job.service';
import { ReviewLeavingSoonService } from './review-leaving-soon.service';

/**
 * Approved review titles still waiting in Plex "Leaving soon": those approved
 * before approval deleted at once. The list shows pending titles (all
 * statuses with `all=true`); cancel pulls a pending title back; delete-now
 * deletes every pending title permanently, right away.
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
  deleteNow(): Promise<ReviewApprovalResult> {
    return this.deletionJob.deletePendingNow();
  }

  @Post('/:id/cancel')
  cancel(@Param('id', ParseIntPipe) id: number): Promise<ReviewPendingItem> {
    return this.leavingSoon.cancel(id);
  }
}
