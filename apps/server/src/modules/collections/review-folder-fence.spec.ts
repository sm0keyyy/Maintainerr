import { createMediaItem } from '../../../test/utils/data';
import { ReviewTarget } from '../actions/review-deletion';
import { assertFolderFence, FolderFenceInput } from './review-folder-fence';
import { ReviewTargetRefused } from './review-target-refused';

describe('arr folder fence', () => {
  const target: ReviewTarget = {
    kind: 'radarr',
    settingsId: 1,
    id: 42,
    providerId: 603,
    path: '/data/library/movies/True Grit (2010)',
    addedAt: '2020-01-01T00:00:00.000Z',
  };
  const own = createMediaItem({
    id: '777',
    type: 'movie',
    title: 'True Grit',
    path: '/movies/True Grit (2010)/True Grit (2010).mkv',
    providerIds: { tmdb: ['603'] },
  });
  const input = (overrides: Partial<FolderFenceInput> = {}): FolderFenceInput => ({
    target,
    roots: ['/data/library/movies'],
    neighbours: [
      {
        id: 7,
        path: '/data/library/movies/Alien (1979)',
        filePath: '/data/library/movies/Alien (1979)/Alien.mkv',
      },
    ],
    inventory: [own],
    ...overrides,
  });
  const refusal = (value: FolderFenceInput) => {
    try {
      assertFolderFence(value);
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewTargetRefused);
      expect((error as ReviewTargetRefused).outcome).toBe('not-deleted');
      return (error as Error).message;
    }
    throw new Error('expected the fence to refuse');
  };

  it('lets a folder that belongs to this title alone through', () => {
    expect(() => assertFolderFence(input())).not.toThrow();
  });

  it('refuses a folder that is a library root or holds one', () => {
    expect(
      refusal(input({ target: { ...target, path: '/data/library/movies/' } })),
    ).toMatch(/library root/);
    expect(
      refusal(input({ target: { ...target, path: '/data/library' } })),
    ).toMatch(/or holds, the library root/);
  });

  it('refuses a folder outside every root, and an arr with no root', () => {
    expect(
      refusal(input({ target: { ...target, path: '/srv/other/True Grit' } })),
    ).toMatch(/not inside an arr root folder/);
    expect(refusal(input({ roots: [] }))).toMatch(/no root folder/);
  });

  it.each([
    ['a parent folder', '/data/library/movies'],
    ['a nested folder', '/data/library/movies/True Grit (2010)/Extras'],
    ['the same folder', '/data/library/movies/True Grit (2010)/'],
  ])('refuses a folder that overlaps another title (%s)', (_label, path) => {
    expect(
      refusal(input({ neighbours: [{ id: 9, path }] })),
    ).toMatch(/overlaps the folder/);
  });

  it("refuses a folder that holds another title's file", () => {
    expect(
      refusal(
        input({
          neighbours: [
            {
              id: 9,
              path: '/data/library/movies/Lurking Fear (1994)',
              filePath:
                '/data/library/movies/True Grit (2010)/Lurking Fear (1994).mkv',
            },
          ],
        }),
      ),
    ).toMatch(/holds the file .*Lurking Fear/);
  });

  it('ignores the title itself among the arr entries', () => {
    expect(() =>
      assertFolderFence(
        input({ neighbours: [{ id: 42, path: target.path, filePath: `${target.path}/a.mkv` }] }),
      ),
    ).not.toThrow();
  });

  it.each([
    ['below the folder', '/data/library/movies/True Grit (2010)/Lurking Fear.mkv'],
    ['under the folder name in Plex’s own mount', '/movies/True Grit (2010)/Lurking Fear.mkv'],
  ])('refuses a folder holding a different Plex title (%s)', (_label, path) => {
    const other = createMediaItem({
      id: '888',
      type: 'movie',
      title: 'Lurking Fear',
      path,
      providerIds: { tmdb: ['70000'] },
    });
    expect(refusal(input({ inventory: [own, other] }))).toMatch(
      /Plex title "Lurking Fear".*different provider id/,
    );
  });

  it('uses the TVDB id for a show', () => {
    const show: ReviewTarget = {
      ...target,
      kind: 'sonarr',
      providerId: 81189,
      path: '/data/library/tv/Breaking Bad',
    };
    const copy = createMediaItem({
      id: '5',
      type: 'show',
      title: 'Breaking Bad',
      path: '/tv/Breaking Bad',
      providerIds: { tvdb: ['81189'], tmdb: ['1396'] },
    });
    expect(() =>
      assertFolderFence({
        target: show,
        roots: ['/data/library/tv'],
        neighbours: [],
        inventory: [copy],
      }),
    ).not.toThrow();
    const other = { ...copy, id: '6', providerIds: { tvdb: ['1'] } };
    expect(
      refusal({
        target: show,
        roots: ['/data/library/tv'],
        neighbours: [],
        inventory: [copy, other],
      }),
    ).toMatch(/different provider id/);
  });

  it.each([
    '/data/library/movies/../movies/True Grit (2010)',
    '/data/library/movies/./True Grit (2010)',
    '/data/library//movies/True Grit (2010)',
    '/data/library/movies/True Grit (2010)//',
    '/data/library/movies/True Grit (2010) ',
    'data/library/movies/True Grit (2010)',
    '/data/library/movies\\True Grit (2010)',
  ])('refuses a non-canonical arr folder (%s)', (path) => {
    expect(refusal(input({ target: { ...target, path } }))).toMatch(
      /not a canonical absolute path/,
    );
  });

  it('refuses a non-canonical root, neighbour folder or neighbour file', () => {
    expect(refusal(input({ roots: ['/data/library/movies/..'] }))).toMatch(
      /arr root folder/,
    );
    expect(
      refusal(
        input({ neighbours: [{ id: 9, path: '/data/library/movies/../x' }] }),
      ),
    ).toMatch(/folder of arr title 9/);
    expect(
      refusal(
        input({
          neighbours: [
            {
              id: 9,
              path: '/data/library/movies/Alien (1979)',
              filePath: '/data/library/movies//True Grit (2010)/a.mkv',
            },
          ],
        }),
      ),
    ).toMatch(/file of arr title 9/);
  });

  it('compares canonical forms: a trailing slash does not hide an overlap', () => {
    expect(
      refusal(
        input({
          roots: ['/data/library/movies/'],
          neighbours: [{ id: 9, path: `${target.path}/` }],
        }),
      ),
    ).toMatch(/overlaps the folder/);
  });
});
