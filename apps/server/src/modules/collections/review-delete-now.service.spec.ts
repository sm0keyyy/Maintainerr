import { ServarrAction } from '@maintainerr/contracts';
import { Mocked, TestBed } from '@suites/unit';
import {
  createCollection,
  createCollectionMedia,
  createMediaItem,
} from '../../../test/utils/data';
import {
  RecycleBinPurgeService,
  RecycleBinRefused,
} from '../actions/recycle-bin-purge.service';
import { PlexStoredWatchService } from '../api/plex-api/plex-stored-watch.service';
import { SeerrApiService } from '../api/seerr-api/seerr-api.service';
import { ServarrService } from '../api/servarr-api/servarr.service';
import { MetadataService } from '../metadata/metadata.service';
import { CollectionHandler } from './collection-handler';
import {
  DeleteNowRequest,
  ReviewDeleteChecks,
  ReviewDeleteNowService,
} from './review-delete-now.service';
import { ReviewProtections } from './review-list';
import { RunReads } from './review-run-reads';
import { ReviewTargetRefused } from './review-target-refused';
import { CollectionsService } from './collections.service';

describe('Immediate review delete', () => {
  const collection = createCollection({
    id: 1,
    type: 'movie',
    libraryId: '1',
    reviewRequired: true,
    arrAction: ServarrAction.DELETE,
    listExclusions: false,
    radarrSettingsId: 1,
    sonarrSettingsId: null,
    sportarrSettingsId: null,
  });
  const membership = createCollectionMedia(collection, {
    mediaServerId: '777',
    tmdbId: 603,
  });
  const plexCopy = createMediaItem({
    id: '777',
    type: 'movie',
    guid: 'plex://movie/5d7768258801970020c96c58',
    providerIds: { tmdb: ['603'] },
  });
  const moviePath = '/data/library/movies/The Matrix (1999)';
  const plan = {
    bin: '/data/recycle-bin/radarr',
    name: 'The Matrix (1999)',
    folder: '/data/recycle-bin/radarr/The Matrix (1999)',
  };

  let service: ReviewDeleteNowService;
  let handler: Mocked<CollectionHandler>;
  let seerr: Mocked<SeerrApiService>;
  let stored: Mocked<PlexStoredWatchService>;
  let recycleBin: Mocked<RecycleBinPurgeService>;
  let collectionService: Mocked<CollectionsService>;
  let getRecycleBin: jest.Mock;
  let arrDelete: jest.Mock;
  let checks: jest.Mocked<ReviewDeleteChecks>;
  let protections: ReviewProtections;

  const request = (): DeleteNowRequest => ({
    collection,
    membership,
    target: {
      kind: 'radarr',
      settingsId: 1,
      id: 42,
      providerId: 603,
      path: moviePath,
      addedAt: '2020-01-01T00:00:00.000Z',
    },
    identity: {
      id: '777',
      title: 'The Matrix',
      year: 1999,
      sizeBytes: 12_000_000_000,
      arrService: 'radarr',
      arrSettingsId: 1,
      arrId: 42,
      plexIds: ['777'],
    },
    inventory: [plexCopy],
    reads: new RunReads(),
    checks,
  });
  const audits = () =>
    collectionService.addLogRecord.mock.calls.map((call) => call[3]);

  beforeEach(async () => {
    const { unit, unitRef } = await TestBed.solitary(
      ReviewDeleteNowService,
    ).compile();
    service = unit;
    protections = {
      requested: new Set(),
      requestedTvdb: new Set(),
      plexWatchlist: new Set(),
      seerrWatchlist: new Set(),
    };
    checks = {
      validateTarget: jest.fn().mockResolvedValue(['777']),
      reviewProtections: jest.fn().mockImplementation(async () => protections),
    };
    stored = unitRef.get(PlexStoredWatchService);
    stored.getReviewSnapshot.mockReturnValue({
      states: new Map(),
      showSizes: new Map(),
    });
    seerr = unitRef.get(SeerrApiService);
    seerr.isConfigured.mockReturnValue(true);
    seerr.removeMediaByTmdbId.mockResolvedValue(true);
    getRecycleBin = jest
      .fn()
      .mockResolvedValue({ path: plan.bin, cleanupDays: 7 });
    unitRef.get(ServarrService).getRadarrApiClient.mockResolvedValue({
      getRecycleBin,
    } as never); // Network client boundary.
    unitRef
      .get(MetadataService)
      .resolveIdsForService.mockResolvedValue({ tmdb: 603, type: 'movie' });
    recycleBin = unitRef.get(RecycleBinPurgeService);
    recycleBin.plan.mockResolvedValue(plan);
    recycleBin.purge.mockResolvedValue(plan.folder);
    collectionService = unitRef.get(CollectionsService);
    // The handler stands in for the Radarr action: it runs the final check,
    // sends the one delete, and reports what Radarr answered.
    arrDelete = jest.fn().mockResolvedValue('deleted');
    handler = unitRef.get(CollectionHandler);
    handler.handleMedia.mockImplementation(
      async (_collection, _row, _reads, approval) => {
        await approval!.beforeDelete();
        const outcome = await arrDelete(approval!.target.id);
        await approval!.recordOutcome(outcome);
        return outcome === 'deleted' ? 'handled' : 'failed';
      },
    );
  });

  it('deletes through the bound arr target, purges only its recycle bin folder, clears Seerr and audits it', async () => {
    const { kind, outcome } = await service.deleteNow(request());

    expect(kind).toBe('deleted');
    expect(outcome).toMatchObject({
      id: '777',
      status: 'deleted',
      reason: null,
      arrDeleted: true,
      seerr: 'cleared',
      purgedFolder: plan.folder,
    });
    const [usedCollection, usedRow, , approval] =
      handler.handleMedia.mock.calls[0];
    expect(usedCollection).toBe(collection);
    expect(usedRow).toBe(membership);
    expect(approval!.target.id).toBe(42);
    expect(arrDelete).toHaveBeenCalledWith(42);
    // The bin is checked against the title's own path before the delete...
    expect(recycleBin.plan).toHaveBeenCalledWith(plan.bin, moviePath);
    expect(recycleBin.plan.mock.invocationCallOrder[0]).toBeLessThan(
      arrDelete.mock.invocationCallOrder[0],
    );
    // ...and only the planned folder is removed after it.
    expect(recycleBin.purge).toHaveBeenCalledTimes(1);
    expect(recycleBin.purge).toHaveBeenCalledWith(plan);
    expect(recycleBin.purge.mock.invocationCallOrder[0]).toBeGreaterThan(
      arrDelete.mock.invocationCallOrder[0],
    );
    expect(checks.validateTarget).toHaveBeenCalledTimes(2);
    expect(seerr.removeMediaByTmdbId).toHaveBeenCalledWith(603, 'movie');
    expect(audits().at(-1)).toEqual({
      type: 'review_deletion',
      data: expect.objectContaining({
        id: '777',
        arrService: 'radarr',
        arrId: 42,
        providerId: 603,
        path: moviePath,
        status: 'deleted',
        seerr: 'cleared',
        purgedFolder: plan.folder,
      }),
    });
  });

  it.each([
    ['a Seerr request', 'Requested in Seerr in the last year'],
    ['a Seerr watchlist', 'On a watchlist'],
    ['a Plex watchlist', 'On a watchlist'],
  ])('saves a title protected by %s and deletes nothing', async (kind, why) => {
    if (kind === 'a Seerr request') protections.requested.add('movie:603');
    if (kind === 'a Seerr watchlist')
      protections.seerrWatchlist.add('movie:603');
    if (kind === 'a Plex watchlist')
      protections.plexWatchlist.add('5d7768258801970020c96c58');

    const result = await service.deleteNow(request());

    expect(result.kind).toBe('saved');
    expect(result.outcome).toMatchObject({ status: 'saved', reason: why });
    expect(handler.handleMedia).not.toHaveBeenCalled();
    expect(recycleBin.plan).not.toHaveBeenCalled();
    expect(recycleBin.purge).not.toHaveBeenCalled();
    expect(seerr.removeMediaByTmdbId).not.toHaveBeenCalled();
  });

  it('saves a title someone watched recently or that is playing', async () => {
    checks.validateTarget.mockRejectedValue(
      new ReviewTargetRefused('saved', 'Affected Plex item was watched recently'),
    );
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('saved');
    expect(result.outcome).toMatchObject({
      status: 'saved',
      reason: 'Affected Plex item was watched recently',
    });
    expect(handler.handleMedia).not.toHaveBeenCalled();
  });

  it('saves a partly watched title', async () => {
    stored.getReviewSnapshot.mockReturnValue({
      states: new Map([['777', { watchers: [], inProgress: true }]]),
      showSizes: new Map(),
    });
    const result = await service.deleteNow(request());
    expect(result.outcome).toMatchObject({
      status: 'saved',
      reason: 'Partly watched by someone',
    });
    expect(handler.handleMedia).not.toHaveBeenCalled();
  });

  it('refuses a title whose arr target no longer matches', async () => {
    checks.validateTarget.mockRejectedValue(
      new ReviewTargetRefused('not-deleted', 'Canonical arr target changed'),
    );
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('refused');
    expect(result.outcome).toMatchObject({
      status: 'failed',
      reason: 'Canonical arr target changed',
      arrDeleted: false,
    });
    expect(handler.handleMedia).not.toHaveBeenCalled();
  });

  it.each([
    'is outside the configured recycle bin',
    'already holds the title folder',
  ])(
    'deletes nothing when the recycle bin %s',
    async (message) => {
      recycleBin.plan.mockRejectedValue(new RecycleBinRefused(message));
      const result = await service.deleteNow(request());
      expect(result.kind).toBe('transient');
      expect(result.outcome).toMatchObject({
        status: 'failed',
        reason: message,
        arrDeleted: false,
      });
      expect(handler.handleMedia).not.toHaveBeenCalled();
      expect(arrDelete).not.toHaveBeenCalled();
      expect(recycleBin.purge).not.toHaveBeenCalled();
    },
  );

  it('deletes nothing when the arr media-management settings cannot be read', async () => {
    getRecycleBin.mockResolvedValue(undefined);
    const result = await service.deleteNow(request());
    expect(result.outcome).toMatchObject({
      status: 'failed',
      reason: 'arr media-management settings unread',
    });
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('reports a missing moved folder as a failure after the arr delete, removing nothing else', async () => {
    recycleBin.purge.mockRejectedValue(
      new RecycleBinRefused(`moved folder ${plan.folder} not found`),
    );
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('cleanup-failed');
    expect(result.outcome).toMatchObject({
      status: 'failed',
      arrDeleted: true,
      purgedFolder: null,
      reason: expect.stringContaining('not found'),
    });
    expect(recycleBin.purge).toHaveBeenCalledTimes(1);
    expect(audits().at(-1)).toEqual({
      type: 'review_deletion',
      data: expect.objectContaining({
        status: 'deleted-with-cleanup-failure',
        purgeError: expect.stringContaining('not found'),
      }),
    });
  });

  it('deletes for good without a purge when the arr has no recycle bin', async () => {
    getRecycleBin.mockResolvedValue({ path: '', cleanupDays: 0 });
    const result = await service.deleteNow(request());
    expect(result.outcome).toMatchObject({
      status: 'deleted',
      arrDeleted: true,
      purgedFolder: null,
    });
    expect(recycleBin.plan).not.toHaveBeenCalled();
    expect(recycleBin.purge).not.toHaveBeenCalled();
  });

  it.each([
    ['not-deleted', 'arr-refused', 'Radarr refused the delete'],
    ['uncertain', 'uncertain', 'Radarr delete outcome uncertain'],
  ])(
    'purges nothing when Radarr answers %s',
    async (answer, kind, reason) => {
      arrDelete.mockResolvedValue(answer);
      const result = await service.deleteNow(request());
      expect(result.kind).toBe(kind);
      expect(result.outcome).toMatchObject({
        status: 'failed',
        arrDeleted: false,
        reason: expect.stringContaining(reason),
      });
      expect(recycleBin.purge).not.toHaveBeenCalled();
      expect(seerr.removeMediaByTmdbId).not.toHaveBeenCalled();
    },
  );

  it('reports a Seerr failure without hiding the completed delete', async () => {
    seerr.removeMediaByTmdbId.mockResolvedValue(undefined);
    const result = await service.deleteNow(request());
    expect(result.outcome).toMatchObject({
      status: 'deleted',
      seerr: 'failed',
    });
  });

  it('refuses a collection that no longer allows whole-title deletion', async () => {
    const result = await service.deleteNow({
      ...request(),
      collection: { ...collection, listExclusions: true },
    });
    expect(result.outcome.status).toBe('failed');
    expect(handler.handleMedia).not.toHaveBeenCalled();
  });

  it('reads protections and the recycle bin settings once for a whole batch', async () => {
    const shared = request();
    await service.deleteNow(shared);
    await service.deleteNow({ ...request(), reads: shared.reads });
    expect(checks.reviewProtections).toHaveBeenCalledTimes(1);
    expect(getRecycleBin).toHaveBeenCalledTimes(1);
    expect(recycleBin.plan).toHaveBeenCalledTimes(2);
  });
});
