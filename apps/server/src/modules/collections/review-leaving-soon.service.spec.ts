import { MediaItem } from '@maintainerr/contracts';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Mocked, TestBed } from '@suites/unit';
import { FindOperator, Repository } from 'typeorm';
import { MediaServerFactory } from '../api/media-server/media-server.factory';
import { IMediaServerService } from '../api/media-server/media-server.interface';
import { ReviewPending } from './entities/review-pending.entities';
import { ReviewLeavingSoonService } from './review-leaving-soon.service';

/** An in-memory review_pending table with the conditional update semantics. */
const fakeTable = () => {
  const rows: ReviewPending[] = [];
  let nextId = 1;
  const matches = (row: ReviewPending, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      const actual = row[key as keyof ReviewPending];
      if (value instanceof FindOperator && Array.isArray(value.value))
        return value.value.includes(actual);
      return actual === value;
    });
  return {
    rows,
    repo: {
      create: (data: Partial<ReviewPending>) =>
        Object.assign(new ReviewPending(), data),
      save: jest.fn(async (row: ReviewPending) => {
        row.id ??= nextId++;
        rows.push({ ...row });
        return row;
      }),
      find: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((row) => matches(row, where)).map((row) => ({ ...row })),
      ),
      findOne: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          rows.find((row) => matches(row, where)) ?? null,
      ),
      update: jest.fn(
        async (
          where: Record<string, unknown>,
          changes: Partial<ReviewPending>,
        ) => {
          const hit = rows.filter((row) => matches(row, where));
          hit.forEach((row) => Object.assign(row, changes));
          return { affected: hit.length };
        },
      ),
      createQueryBuilder: () => ({
        select: () => ({
          distinct: () => ({
            getRawMany: async () => [
              ...new Map(
                rows.map((row) => [
                  row.plexCollectionId,
                  {
                    row_libraryId: row.libraryId,
                    row_plexCollectionId: row.plexCollectionId,
                  },
                ]),
              ).values(),
            ],
          }),
        }),
      }),
    },
  };
};

describe('Leaving soon queue', () => {
  const seed = (id: string): ReviewPending => {
    const row = Object.assign(new ReviewPending(), {
      id: table.rows.length + 1,
      collectionId: 1,
      mediaServerId: id,
      title: `Movie ${id}`,
      year: 2001,
      arrService: 'radarr',
      arrSettingsId: 1,
      arrId: Number(id),
      providerId: Number(id) + 100,
      path: `/data/library/movies/${id}`,
      addedAt: '2020-01-01T00:00:00.000Z',
      sizeBytes: 1000,
      plexIds: [id],
      libraryId: '1',
      plexCollectionId: '9001',
      approvedAt: new Date('2026-11-24T12:00:00Z'),
      deleteAt: new Date('2026-12-08T12:00:00Z'),
      status: 'pending',
      resolvedAt: null,
      note: null,
      seerr: null,
      verifiedAt: null,
    } satisfies Partial<ReviewPending>);
    table.rows.push(row);
    return row;
  };
  let service: ReviewLeavingSoonService;
  let table: ReturnType<typeof fakeTable>;
  let server: Mocked<IMediaServerService>;

  beforeEach(async () => {
    table = fakeTable();
    const { unit, unitRef } = await TestBed.solitary(ReviewLeavingSoonService)
      .mock(getRepositoryToken(ReviewPending) as string)
      .impl(() => table.repo as unknown as Repository<ReviewPending>)
      .compile();
    service = unit;
    server = {
      updateCollection: jest.fn().mockResolvedValue({ id: '9001' }),
      removeFromCollection: jest.fn().mockResolvedValue(undefined),
      getCollectionChildren: jest.fn().mockResolvedValue([]),
    } as unknown as Mocked<IMediaServerService>; // Collection calls only.
    unitRef.get(MediaServerFactory).getService.mockResolvedValue(server);
  });

  it('cancels a pending title before its date and takes it off Plex', async () => {
    const row = seed('2');
    const cancelled = await service.cancel(row.id);
    expect(cancelled).toMatchObject({ id: row.id, status: 'cancelled' });
    expect(table.rows[0].status).toBe('cancelled');
    expect(table.rows[0].resolvedAt).toBeInstanceOf(Date);
    expect(server.removeFromCollection).toHaveBeenCalledWith('9001', '2');
    expect(await service.list({})).toEqual([]);
    expect(await service.list({ all: true })).toEqual([
      expect.objectContaining({ status: 'cancelled' }),
    ]);
  });

  it('refuses to cancel a title the job is already deleting', async () => {
    const row = seed('2');
    expect(await service.transition(row, 'pending', 'deleting')).toBe(true);
    await expect(service.cancel(row.id)).rejects.toThrow(ConflictException);
    await expect(service.cancel(999)).rejects.toThrow(NotFoundException);
    expect(table.rows[0].status).toBe('deleting');
  });

  it('cancels every pending approval of a title kept forever', async () => {
    seed('2');
    seed('4');
    const cancelled = await service.cancelTitle('2', 'Kept forever');
    expect(cancelled.map((row) => row.mediaServerId)).toEqual(['2']);
    expect(table.rows.map((row) => [row.mediaServerId, row.status])).toEqual([
      ['2', 'cancelled'],
      ['4', 'pending'],
    ]);
    expect(server.removeFromCollection).toHaveBeenCalledWith('9001', '2');
  });

  it('removes Plex Leaving soon children without an active approval', async () => {
    const kept = seed('2');
    server.getCollectionChildren.mockResolvedValue([
      { id: kept.mediaServerId } as MediaItem,
      { id: 'stray' } as MediaItem,
    ]);
    await service.reconcile();
    expect(server.removeFromCollection.mock.calls).toEqual([['9001', 'stray']]);
  });

  it('reads the shelf from Plex itself, past the child cache', async () => {
    server.getCollectionChildren.mockResolvedValue([
      { id: '2' } as MediaItem,
      { id: '4' } as MediaItem,
    ]);
    await expect(service.children('9001')).resolves.toEqual(
      new Set(['2', '4']),
    );
    expect(server.getCollectionChildren).toHaveBeenCalledWith('9001', false);
  });

  it('fails closed when the shelf cannot be read', async () => {
    server.getCollectionChildren.mockRejectedValue(new Error('Plex 500'));
    await expect(service.children('9001')).rejects.toThrow('Plex 500');
  });
});
