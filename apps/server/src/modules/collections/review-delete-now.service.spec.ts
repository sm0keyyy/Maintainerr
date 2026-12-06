import { ServarrAction } from '@maintainerr/contracts';
import { Mocked, TestBed } from '@suites/unit';
import {
  createCollection,
  createCollectionMedia,
  createMediaItem,
} from '../../../test/utils/data';
import {
  MovedFolder,
  RecycleBinPurgeService,
  RecycleBinRefused,
} from '../actions/recycle-bin-purge.service';
import { PlexStoredWatchService } from '../api/plex-api/plex-stored-watch.service';
import { SeerrApiService } from '../api/seerr-api/seerr-api.service';
import { ServarrService } from '../api/servarr-api/servarr.service';
import { MetadataService } from '../metadata/metadata.service';
import { CollectionHandler } from './collection-handler';
import { CollectionsService } from './collections.service';
import {
  DeleteNowRequest,
  ReviewDeleteChecks,
  ReviewDeleteNowService,
} from './review-delete-now.service';
import { ReviewProtections } from './review-list';
import { ReviewTargetRefused } from './review-target-refused';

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
    path: '/movies/The Matrix (1999)/The Matrix (1999).mkv',
    providerIds: { tmdb: ['603'] },
  });
  const moviePath = '/data/library/movies/The Matrix (1999)';
  const plan = {
    root: '/data/recycle-bin',
    bin: '/data/recycle-bin/radarr',
    name: 'The Matrix (1999)',
    folder: '/data/recycle-bin/radarr/The Matrix (1999)',
  };
  const moved: MovedFolder = {
    dev: BigInt(1),
    ino: BigInt(2),
    mtimeNs: BigInt(3),
  };

  let service: ReviewDeleteNowService;
  let handler: Mocked<CollectionHandler>;
  let seerr: Mocked<SeerrApiService>;
  let stored: Mocked<PlexStoredWatchService>;
  let recycleBin: Mocked<RecycleBinPurgeService>;
  let collectionService: Mocked<CollectionsService>;
  let getRecycleBin: jest.Mock;
  let getRootFolders: jest.Mock;
  let getMovies: jest.Mock;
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
    getRootFolders = jest
      .fn()
      .mockResolvedValue([{ id: 1, path: '/data/library/movies' }]);
    getMovies = jest.fn().mockResolvedValue([
      {
        id: 42,
        path: moviePath,
        movieFile: { path: `${moviePath}/The Matrix (1999).mkv` },
      },
      {
        id: 7,
        path: '/data/library/movies/Alien (1979)',
        movieFile: { path: '/data/library/movies/Alien (1979)/Alien.mkv' },
      },
    ]);
    unitRef.get(ServarrService).getRadarrApiClient.mockResolvedValue({
      getRecycleBin,
      getRootFolders,
      getMovies,
    } as never); // Network client boundary.
    unitRef
      .get(MetadataService)
      .resolveIdsForService.mockResolvedValue({ tmdb: 603, type: 'movie' });
    recycleBin = unitRef.get(RecycleBinPurgeService);
    recycleBin.plan.mockResolvedValue(plan);
    recycleBin.capture.mockResolvedValue(moved);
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
    // The pinned bin is planned against the title's own path and the arr's
    // root folders before the delete; the folder is noted right after it;
    // only that folder is removed, and only if it is still the one noted.
    expect(recycleBin.plan).toHaveBeenCalledWith(
      plan.bin,
      moviePath,
      'radarr',
      ['/data/library/movies'],
    );
    const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
      mock.mock.invocationCallOrder[0];
    expect(order(recycleBin.plan)).toBeLessThan(order(arrDelete));
    expect(order(recycleBin.capture)).toBeGreaterThan(order(arrDelete));
    expect(recycleBin.capture).toHaveBeenCalledWith(plan);
    expect(recycleBin.purge).toHaveBeenCalledTimes(1);
    expect(recycleBin.purge).toHaveBeenCalledWith(plan, moved);
    expect(order(recycleBin.purge)).toBeGreaterThan(
      order(recycleBin.capture),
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
    expect(arrDelete).not.toHaveBeenCalled();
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
    expect(arrDelete).not.toHaveBeenCalled();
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
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('reads partly watched state, requests and watchlists again for every title, just before its delete', async () => {
    await service.deleteNow(request());
    await service.deleteNow(request());
    expect(stored.getReviewSnapshot).toHaveBeenCalledTimes(2);
    expect(checks.reviewProtections).toHaveBeenCalledTimes(2);
    expect(getRecycleBin).toHaveBeenCalledTimes(2);
    expect(getRootFolders).toHaveBeenCalledTimes(2);
    expect(
      checks.reviewProtections.mock.invocationCallOrder[0],
    ).toBeLessThan(arrDelete.mock.invocationCallOrder[0]);
  });

  it('deletes nothing when Seerr requests or watchlists cannot be read', async () => {
    checks.reviewProtections.mockRejectedValue(new Error('Seerr unread'));
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('transient');
    expect(result.outcome).toMatchObject({
      status: 'failed',
      reason: 'Seerr unread',
      arrDeleted: false,
    });
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('deletes nothing when the stored watch state cannot be read', async () => {
    stored.getReviewSnapshot.mockImplementation(() => {
      throw new Error('database locked');
    });
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('transient');
    expect(result.outcome.reason).toBe('database locked');
    expect(arrDelete).not.toHaveBeenCalled();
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
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it.each([
    [
      'overlaps another title',
      {
        id: 9,
        path: '/data/library/movies',
      },
      /overlaps the folder/,
    ],
    [
      "holds another title's file",
      {
        id: 9,
        path: '/data/library/movies/Lurking Fear (1994)',
        movieFile: { path: `${moviePath}/Lurking Fear (1994).mkv` },
      },
      /holds the file/,
    ],
  ])('refuses before the arr delete when the folder %s', async (_what, extra, message) => {
    getMovies.mockResolvedValue([{ id: 42, path: moviePath }, extra]);
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('refused');
    expect(result.outcome).toMatchObject({
      status: 'failed',
      arrDeleted: false,
      reason: expect.stringMatching(message),
    });
    expect(arrDelete).not.toHaveBeenCalled();
    expect(recycleBin.plan).not.toHaveBeenCalled();
  });

  it('refuses before the arr delete when the folder is a library root', async () => {
    getRootFolders.mockResolvedValue([{ id: 1, path: moviePath }]);
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('refused');
    expect(result.outcome.reason).toMatch(/library root/);
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('refuses before the arr delete when the folder holds a different Plex title', async () => {
    const other = createMediaItem({
      id: '888',
      type: 'movie',
      title: 'Lurking Fear',
      path: '/movies/The Matrix (1999)/Lurking Fear.mkv',
      providerIds: { tmdb: ['70000'] },
    });
    const result = await service.deleteNow({
      ...request(),
      inventory: [plexCopy, other],
    });
    expect(result.kind).toBe('refused');
    expect(result.outcome.reason).toMatch(/Plex title "Lurking Fear"/);
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('deletes nothing when the arr library or root folders cannot be read', async () => {
    getMovies.mockResolvedValue(undefined);
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('transient');
    expect(result.outcome.reason).toMatch(/unread/);
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it.each([
    'is not the pinned bin',
    'is outside the configured recycle bin',
    'already holds the title folder',
  ])('deletes nothing when the recycle bin %s', async (message) => {
    recycleBin.plan.mockRejectedValue(new RecycleBinRefused(message));
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('transient');
    expect(result.outcome).toMatchObject({
      status: 'failed',
      reason: message,
      arrDeleted: false,
    });
    expect(arrDelete).not.toHaveBeenCalled();
    expect(recycleBin.purge).not.toHaveBeenCalled();
  });

  it('deletes nothing when the arr media-management settings cannot be read', async () => {
    getRecycleBin.mockResolvedValue(undefined);
    const result = await service.deleteNow(request());
    expect(result.outcome).toMatchObject({ status: 'failed' });
    expect(result.outcome.reason).toMatch(/unread/);
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('reports a missing moved folder as a failure after the arr delete, removing nothing else', async () => {
    recycleBin.capture.mockRejectedValue(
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
    expect(recycleBin.purge).not.toHaveBeenCalled();
    expect(audits().at(-1)).toEqual({
      type: 'review_deletion',
      data: expect.objectContaining({
        status: 'deleted-with-cleanup-failure',
        purgeError: expect.stringContaining('not found'),
      }),
    });
  });

  it('reports a folder that changed since the arr moved it', async () => {
    recycleBin.purge.mockRejectedValue(
      new RecycleBinRefused('no longer the folder the arr moved there'),
    );
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('cleanup-failed');
    expect(result.outcome.reason).toContain('no longer the folder');
  });

  it.each([
    ['an empty bin', { path: '', cleanupDays: 0 }],
    ['another bin', { path: '/data/recycle-bin/sonarr', cleanupDays: 7 }],
  ])('refuses the delete when the arr reports %s', async (_what, bin) => {
    getRecycleBin.mockResolvedValue(bin);
    recycleBin.plan.mockImplementation(async (reported) => {
      throw new RecycleBinRefused(
        `radarr reports recycle bin "${reported}"; it must be ${plan.bin}`,
      );
    });
    const result = await service.deleteNow(request());
    expect(recycleBin.plan).toHaveBeenCalledWith(
      bin.path,
      moviePath,
      'radarr',
      ['/data/library/movies'],
    );
    expect(result.outcome).toMatchObject({
      status: 'failed',
      arrDeleted: false,
      reason: expect.stringContaining('must be'),
    });
    expect(arrDelete).not.toHaveBeenCalled();
    expect(recycleBin.capture).not.toHaveBeenCalled();
    expect(recycleBin.purge).not.toHaveBeenCalled();
  });

  it('makes the watch and session re-check the last step before the arr delete', async () => {
    await service.deleteNow(request());
    const last = checks.validateTarget.mock.invocationCallOrder[1];
    expect(last).toBeGreaterThan(checks.reviewProtections.mock.invocationCallOrder[0]);
    expect(last).toBeGreaterThan(getRecycleBin.mock.invocationCallOrder[0]);
    expect(last).toBeGreaterThan(recycleBin.plan.mock.invocationCallOrder[0]);
    expect(last).toBeLessThan(arrDelete.mock.invocationCallOrder[0]);
  });

  it('saves a title that starts playing during the slow reads, deleting nothing', async () => {
    checks.validateTarget
      .mockResolvedValueOnce(['777'])
      .mockRejectedValueOnce(
        new ReviewTargetRefused('saved', 'Affected Plex item is playing'),
      );
    const result = await service.deleteNow(request());
    // The slow work happened first; the session check came after it.
    expect(recycleBin.plan).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('saved');
    expect(result.outcome.reason).toBe('Affected Plex item is playing');
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('refuses when the Plex copies of the title changed during the final checks', async () => {
    checks.validateTarget
      .mockResolvedValueOnce(['777'])
      .mockResolvedValueOnce(['777', '888']);
    const result = await service.deleteNow(request());
    expect(result.kind).toBe('refused');
    expect(result.outcome.reason).toMatch(/changed during the final checks/);
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('runs the caller final check after the slow work and before the last watch/session check, and stops the delete when it throws', async () => {
    const finalCheck = jest
      .fn()
      .mockRejectedValue(new ReviewTargetRefused('saved', 'taken off the shelf'));
    const result = await service.deleteNow({ ...request(), finalCheck });
    expect(result.outcome).toMatchObject({
      status: 'saved',
      reason: 'taken off the shelf',
    });
    // Only the early look ran; the final watch/session check was never reached.
    expect(checks.validateTarget).toHaveBeenCalledTimes(1);
    expect(recycleBin.plan).toHaveBeenCalledTimes(1);
    expect(arrDelete).not.toHaveBeenCalled();
  });

  it('leaves no read between the last watch/session check and the arr delete', async () => {
    const finalCheck = jest.fn().mockResolvedValue(undefined);
    await service.deleteNow({ ...request(), finalCheck });
    const lastCheck = checks.validateTarget.mock.invocationCallOrder[1];
    expect(finalCheck.mock.invocationCallOrder[0]).toBeGreaterThan(
      recycleBin.plan.mock.invocationCallOrder[0],
    );
    expect(finalCheck.mock.invocationCallOrder[0]).toBeLessThan(lastCheck);
    expect(lastCheck).toBeLessThan(arrDelete.mock.invocationCallOrder[0]);
    // Everything that reads over the network ran before the last check.
    for (const read of [
      getRecycleBin,
      getRootFolders,
      getMovies,
      checks.reviewProtections,
      stored.getReviewSnapshot,
    ])
      for (const at of (read as jest.Mock).mock.invocationCallOrder)
        expect(at).toBeLessThan(lastCheck);
    expect(arrDelete).toHaveBeenCalledTimes(1);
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
      expect(recycleBin.capture).not.toHaveBeenCalled();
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
});
