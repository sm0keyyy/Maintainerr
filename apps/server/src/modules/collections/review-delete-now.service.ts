import {
  ECollectionLogType,
  MediaItem,
  ReviewApprovalOutcome,
  ReviewArrOutcome,
  ReviewDeletionResult,
  ReviewDeletionStatus,
  ReviewSeerrOutcome,
  ReviewTitleIdentity,
} from '@maintainerr/contracts';
import { Injectable } from '@nestjs/common';
import {
  MovedFolder,
  RecycleBinPlan,
  RecycleBinPurgeService,
} from '../actions/recycle-bin-purge.service';
import { allowsReviewDeletion, ReviewTarget } from '../actions/review-deletion';
import {
  PlexStoredWatchService,
  StoredReviewSnapshot,
} from '../api/plex-api/plex-stored-watch.service';
import { SeerrApiService } from '../api/seerr-api/seerr-api.service';
import { ServarrService } from '../api/servarr-api/servarr.service';
import { MaintainerrLogger } from '../logging/logs.service';
import { MetadataService } from '../metadata/metadata.service';
import { ArrLookupCache } from '../rules/helpers/arr-lookup-cache';
import { CollectionHandler } from './collection-handler';
import type { CollectionReviewService } from './collection-review.service';
import { CollectionsService } from './collections.service';
import { Collection } from './entities/collection.entities';
import { CollectionMedia } from './entities/collection_media.entities';
import { assertFolderFence, FenceNeighbour } from './review-folder-fence';
import { requestOrWatchlistHit } from './review-list';
import { ReviewTargetRefused } from './review-target-refused';

const REVIEW_WINDOW_MS = 365 * 86400000;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The review checks this service reuses. The review service passes itself;
 * this service never injects it, because the review service injects this one.
 */
export type ReviewDeleteChecks = Pick<
  CollectionReviewService,
  'validateTarget' | 'reviewProtections'
>;

export interface DeleteNowRequest {
  collection: Collection;
  membership: CollectionMedia;
  /** The arr target bound to the title. */
  target: ReviewTarget;
  identity: ReviewTitleIdentity;
  /** Fresh Plex inventory, one read for the whole batch. */
  inventory: MediaItem[];
  checks: ReviewDeleteChecks;
  /**
   * Runs after the slow reads and planning and immediately before the final
   * watch/session check, which is the last step before the arr request. Put
   * any network read here, not after that check. Throw to stop the delete (a
   * ReviewTargetRefused says why).
   */
  finalCheck?: () => Promise<void>;
}

/**
 * How the attempt ended, for callers that keep a queue row:
 * `deleted`: gone, cleaned up; `cleanup-failed`: gone from the arr but a later
 * step failed; `saved`: a protection applied; `refused`: the bound target no
 * longer matches or its folder is not this title's alone; `arr-refused`,
 * `uncertain`: the arr said no, or did not answer; `transient`: nothing was
 * sent and a later try may work.
 */
export type DeleteNowKind =
  | 'deleted'
  | 'cleanup-failed'
  | 'saved'
  | 'refused'
  | 'arr-refused'
  | 'uncertain'
  | 'transient';

export interface DeleteNowResult {
  kind: DeleteNowKind;
  outcome: ReviewApprovalOutcome;
}

/** What the arr reports about itself, read fresh before each delete. */
interface ArrState {
  /** The Recycling Bin folder; empty when the arr has none. */
  binPath: string;
  roots: string[];
  neighbours: FenceNeighbour[];
}

/**
 * Deletes one title the operator approved, permanently and at once, through
 * the same protected path the daily Leaving soon job uses: identity and arr
 * target binding, the protection re-check (recent watch, playing session,
 * Seerr request or watchlist, partly watched), the arr delete with files, the
 * title's folder removed from the arr recycle bin, the Seerr entry cleared and
 * an audit record in the collection log. Nothing here touches Plex "Leaving
 * soon". Callers hold the rules and collections execution lock.
 *
 * Everything that can protect a title or fence its folder is read again in
 * the hook that runs right before the arr request, for each title, with no
 * cache shared between titles: partly watched state, Seerr requests and
 * watchlists (unreadable state refuses the delete), that the arr folder is
 * this title's alone, and the recycle bin it will move into.
 */
@Injectable()
export class ReviewDeleteNowService {
  constructor(
    private readonly handler: CollectionHandler,
    private readonly seerr: SeerrApiService,
    private readonly servarr: ServarrService,
    private readonly metadata: MetadataService,
    private readonly storedWatch: PlexStoredWatchService,
    private readonly collectionService: CollectionsService,
    private readonly recycleBin: RecycleBinPurgeService,
    private readonly logger: MaintainerrLogger,
  ) {
    logger.setContext(ReviewDeleteNowService.name);
  }

  async deleteNow(request: DeleteNowRequest): Promise<DeleteNowResult> {
    const { collection, membership, target, identity, inventory } = request;
    const arr = target.kind === 'radarr' ? 'Radarr' : 'Sonarr';
    const result = (
      kind: DeleteNowKind,
      status: ReviewApprovalOutcome['status'],
      reason: string | null,
      extra: Partial<ReviewApprovalOutcome> = {},
    ): DeleteNowResult => ({
      kind,
      outcome: {
        ...identity,
        plexIds: [...identity.plexIds],
        status,
        reason,
        arrDeleted: false,
        seerr: null,
        purgedFolder: null,
        at: new Date().toISOString(),
        ...extra,
      },
    });
    const notDeleted = (error: unknown): DeleteNowResult => {
      if (error instanceof ReviewTargetRefused)
        return error.outcome === 'saved'
          ? result('saved', 'saved', error.message)
          : result('refused', 'failed', error.message);
      return result('transient', 'failed', errorText(error));
    };

    if (!allowsReviewDeletion(collection))
      return result(
        'transient',
        'failed',
        'the review collection no longer allows deletion (needs whole-title Delete without list exclusions)',
      );

    let tmdbId: number | null;
    try {
      // An early look, so a changed target is refused before the fresh reads.
      identity.plexIds = await request.checks.validateTarget(
        collection,
        membership,
        target,
        inventory,
      );
      // The Plex item still exists here; after the delete it may not.
      tmdbId = await this.tmdbId(identity, membership, target);
    } catch (error) {
      return notDeleted(error);
    }

    const audit = (status: ReviewDeletionStatus, extra = {}) =>
      ({
        ...identity,
        plexIds: [...identity.plexIds],
        status,
        providerId: target.providerId,
        path: target.path,
        ...extra,
        at: new Date().toISOString(),
      }) satisfies ReviewDeletionResult;
    const state: {
      arr: ReviewArrOutcome;
      sent: boolean;
      recorded?: ReviewDeletionStatus;
      auditFailed: boolean;
      plan: RecycleBinPlan | null;
      moved?: MovedFolder;
      captureError?: string;
    } = { arr: 'not-deleted', sent: false, auditFailed: false, plan: null };
    const recordOutcome = async (status: ReviewArrOutcome) => {
      state.sent = true;
      state.arr = status;
      // First thing after the arr answers: note which directory it moved.
      if (status === 'deleted' && state.plan) {
        try {
          state.moved = await this.recycleBin.capture(state.plan);
        } catch (error) {
          state.captureError = errorText(error);
        }
      }
      state.auditFailed = !(await this.record(collection, audit(status)));
      state.recorded = status;
    };
    const beforeDelete = async () => {
      state.plan = null;
      // The slow reads and planning come first; the checks that decide on a
      // title being watched or playing come last, so they are the newest
      // look at it before the arr request.
      const type = collection.type as 'movie' | 'show';
      const copies = inventory.filter((item) =>
        identity.plexIds.includes(item.id),
      );
      const kept = await this.protectedReason(
        type,
        copies,
        tmdbId,
        target,
        request.checks,
      );
      if (kept) throw new ReviewTargetRefused('saved', kept);
      const arrState = await this.readArr(target);
      assertFolderFence({
        target,
        roots: arrState.roots,
        neighbours: arrState.neighbours,
        inventory,
      });
      // An empty or different bin refuses here; there is no delete without
      // the pinned recycle bin to purge from.
      const plan = await this.recycleBin.plan(
        arrState.binPath,
        target.path,
        target.kind,
        arrState.roots,
      );
      // Any other network read the caller needs comes before the final
      // watch/session check, so nothing slow sits between that check and the
      // arr request.
      await request.finalCheck?.();
      const examined = [...identity.plexIds].sort().join(',');
      identity.plexIds = await request.checks.validateTarget(
        collection,
        membership,
        target,
        inventory,
      );
      if ([...identity.plexIds].sort().join(',') !== examined)
        throw new ReviewTargetRefused(
          'not-deleted',
          'The Plex copies of the title changed during the final checks',
        );
      state.plan = plan;
    };
    let cleanupFailed = false;
    let failure: unknown;
    try {
      const handled = await this.handler.handleMedia(
        collection,
        membership,
        new ArrLookupCache(),
        { target, beforeDelete, recordOutcome },
      );
      cleanupFailed = state.arr === 'deleted' && handled !== 'handled';
    } catch (error) {
      failure = error;
      cleanupFailed = state.arr === 'deleted';
    }

    if (!state.sent) {
      // No arr request left: the title is intact.
      if (failure) return notDeleted(failure);
      return result(
        'transient',
        'failed',
        'the collection handler refused the delete',
      );
    }
    if (state.arr !== 'deleted')
      return state.arr === 'uncertain'
        ? result(
            'uncertain',
            'failed',
            `${arr} delete outcome uncertain; check ${arr} before acting`,
          )
        : result('arr-refused', 'failed', `${arr} refused the delete`);

    let seerr: ReviewSeerrOutcome;
    try {
      seerr = await this.clearSeerr(tmdbId, target.kind);
    } catch (error) {
      this.logger.warn(`Seerr cleanup failed: ${errorText(error)}`);
      seerr = 'failed';
    }
    let purgedFolder: string | undefined;
    let purgeError: string | undefined;
    if (state.plan) {
      try {
        if (!state.moved)
          throw new Error(
            `moved folder not recorded after the arr delete: ${state.captureError ?? 'unknown'}`,
          );
        purgedFolder = await this.recycleBin.purge(state.plan, state.moved);
      } catch (error) {
        purgeError = errorText(error);
        this.logger.error(
          `Recycle bin cleanup failed for ${identity.title}: ${purgeError}`,
        );
      }
    }
    const problems = [
      ...(failure ? [errorText(failure)] : []),
      ...(cleanupFailed && !failure
        ? ['the collection handler did not finish']
        : []),
      ...(state.auditFailed ? ['the audit record was not saved'] : []),
      ...(purgeError ? [purgeError] : []),
    ];
    const status: ReviewDeletionStatus = problems.length
      ? 'deleted-with-cleanup-failure'
      : 'deleted';
    await this.record(
      collection,
      audit(status, {
        seerr,
        ...(purgedFolder ? { purgedFolder } : {}),
        ...(purgeError ? { purgeError } : {}),
      }),
    );
    const extra = {
      arrDeleted: true,
      seerr,
      purgedFolder: purgedFolder ?? null,
    };
    return problems.length
      ? result(
          'cleanup-failed',
          'failed',
          `Deleted from ${arr}, but cleanup failed: ${problems.join('; ')}`,
          extra,
        )
      : result('deleted', 'deleted', null, extra);
  }

  /** The TMDB id Seerr knows the title by. */
  private async tmdbId(
    identity: ReviewTitleIdentity,
    membership: CollectionMedia,
    target: ReviewTarget,
  ): Promise<number | null> {
    try {
      const ids = await this.metadata.resolveIdsForService(
        identity.id,
        'seerr',
      );
      const resolved = Number(ids?.tmdb);
      if (Number.isSafeInteger(resolved) && resolved > 0) return resolved;
    } catch (error) {
      this.logger.debug(error);
    }
    if (target.kind === 'radarr') return target.providerId;
    return membership.tmdbId ?? null;
  }

  /**
   * M18, read fresh for this title alone: a Seerr request in the last year,
   * any watchlist, or a partly watched copy protects it. Null when none
   * applies; throws when any source cannot be read.
   */
  private async protectedReason(
    type: 'movie' | 'show',
    copies: MediaItem[],
    tmdbId: number | null,
    target: ReviewTarget,
    checks: ReviewDeleteChecks,
  ): Promise<string | null> {
    const snapshot: StoredReviewSnapshot =
      await this.storedWatch.getReviewSnapshot(type);
    const partly = copies.find(
      (copy) => snapshot.states.get(copy.id)?.inProgress,
    );
    if (partly) return 'Partly watched by someone';
    const protections = await checks.reviewProtections(
      Date.now() - REVIEW_WINDOW_MS,
    );
    const hit = requestOrWatchlistHit(
      protections,
      type,
      new Set(tmdbId ? [tmdbId] : []),
      target.providerId,
      copies,
    );
    if (hit === 'unverified')
      throw new Error(
        'watchlist state unverified: a Plex copy uses a legacy agent',
      );
    if (hit === 'seerr-request') return 'Requested in Seerr in the last year';
    if (hit === 'watchlist') return 'On a watchlist';
    return null;
  }

  /** The arr's recycle bin, root folders and every other tracked title. */
  private async readArr(target: ReviewTarget): Promise<ArrState> {
    const unread = () =>
      new Error('arr media-management settings, root folders or library unread');
    if (target.kind === 'radarr') {
      const api = await this.servarr.getRadarrApiClient(target.settingsId);
      const [bin, roots, movies] = await Promise.all([
        api.getRecycleBin(),
        api.getRootFolders({ fresh: true }),
        api.getMovies(),
      ]);
      if (!bin || !Array.isArray(roots) || !Array.isArray(movies))
        throw unread();
      return {
        binPath: bin.path,
        roots: roots.map((folder) => folder.path).filter(Boolean),
        neighbours: movies.map((movie) => ({
          id: movie.id,
          path: movie.path,
          filePath: movie.movieFile?.path,
        })),
      };
    }
    const api = await this.servarr.getSonarrApiClient(target.settingsId);
    const [bin, roots, series] = await Promise.all([
      api.getRecycleBin(),
      api.getRootFolders({ fresh: true }),
      api.getSeries(),
    ]);
    if (!bin || !Array.isArray(roots) || !Array.isArray(series)) throw unread();
    return {
      binPath: bin.path,
      roots: roots.map((folder) => folder.path).filter(Boolean),
      neighbours: series.map((show) => ({ id: show.id, path: show.path })),
    };
  }

  /** Clears the Seerr media entry and its requests so it can be re-requested. */
  private async clearSeerr(
    tmdbId: number | null,
    arr: 'radarr' | 'sonarr',
  ): Promise<ReviewSeerrOutcome> {
    if (!this.seerr.isConfigured()) return 'not-configured';
    if (!tmdbId) return 'no-tmdb-id';
    const removed = await this.seerr.removeMediaByTmdbId(
      tmdbId,
      arr === 'radarr' ? 'movie' : 'tv',
    );
    return removed === true
      ? 'cleared'
      : removed === false
        ? 'no-entry'
        : 'failed';
  }

  private async record(
    collection: Collection,
    outcome: ReviewDeletionResult,
  ): Promise<boolean> {
    const message = `Review deletion ${outcome.status}: ${JSON.stringify(outcome)}`;
    this.logger.log(message);
    try {
      await this.collectionService.addLogRecord(
        collection,
        message,
        ECollectionLogType.MEDIA,
        { type: 'review_deletion', data: outcome },
      );
      return true;
    } catch {
      this.logger.error(
        `Could not persist deletion audit; retained in application log: ${JSON.stringify(outcome)}`,
      );
      return false;
    }
  }
}
