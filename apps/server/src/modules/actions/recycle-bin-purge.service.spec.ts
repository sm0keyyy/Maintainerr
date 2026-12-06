import { TestBed } from '@suites/unit';
import { rm } from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RecycleBinPurgeService,
  RecycleBinRefused,
} from './recycle-bin-purge.service';

// Real by default; a test can make one removal fail.
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual('node:fs/promises');
  return { ...actual, rm: jest.fn(actual.rm) };
});

describe('RecycleBinPurgeService', () => {
  let sandbox: string;
  let root: string;
  let bin: string;
  let outside: string;
  let service: RecycleBinPurgeService;
  const previousRoot = process.env.REVIEW_RECYCLE_BIN_ROOT;

  const moved = (name: string, base = bin) => {
    const folder = join(base, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'movie.mkv'), 'data');
    return folder;
  };

  beforeEach(async () => {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'recycle-bin-')));
    root = join(sandbox, 'recycle-bin');
    bin = join(root, 'radarr');
    outside = join(sandbox, 'media');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(root, 'sonarr'));
    mkdirSync(outside);
    process.env.REVIEW_RECYCLE_BIN_ROOT = root;
    ({ unit: service } = await TestBed.solitary(
      RecycleBinPurgeService,
    ).compile());
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.REVIEW_RECYCLE_BIN_ROOT;
    else process.env.REVIEW_RECYCLE_BIN_ROOT = previousRoot;
  });

  describe('plan', () => {
    it('names the title folder directly inside the pinned arr bin', async () => {
      await expect(
        service.plan(`${bin}/`, '/data/library/movies/The Matrix (1999)/', 'radarr'),
      ).resolves.toEqual({
        root,
        bin,
        name: 'The Matrix (1999)',
        folder: join(bin, 'The Matrix (1999)'),
      });
      await expect(
        service.plan(join(root, 'sonarr'), '/data/library/tv/Show', 'sonarr'),
      ).resolves.toMatchObject({ bin: join(root, 'sonarr'), name: 'Show' });
    });

    it('keeps the folder name exactly as the arr path spells it', async () => {
      const plan = await service.plan(
        bin,
        '/data/library/movies/Alien: Covenant (2017) [4K]',
        'radarr',
      );
      expect(plan.name).toBe('Alien: Covenant (2017) [4K]');
    });

    it.each([
      ['a backslash', 'D:\\Movies\\Alien (1979)'],
      ['a backslash in a POSIX path', '/movies/Alien\\ (1979)'],
      ['leading whitespace', ' /movies/Alien (1979)'],
      ['trailing whitespace', '/movies/Alien (1979) '],
      ['a trailing space in the name', '/movies/Alien (1979) /'],
      ['a relative path', 'movies/Alien (1979)'],
      ['no folder name', '/'],
      ['a parent step as the name', '/movies/..'],
      ['an empty path', ''],
    ])('refuses an arr path with %s', async (_label, titlePath) => {
      await expect(service.plan(bin, titlePath, 'radarr')).rejects.toThrow(
        RecycleBinRefused,
      );
    });

    it.each([
      join('/', 'data', 'media'),
      '/',
      '/tmp',
      '../recycle-bin/radarr',
      'radarr',
    ])('refuses a bin the arr reports that is not its pinned bin (%s)', async (reported) => {
      await expect(
        service.plan(reported, '/movies/Alien', 'radarr'),
      ).rejects.toThrow(RecycleBinRefused);
    });

    it('refuses the other arr bin and the bare root', async () => {
      await expect(
        service.plan(join(root, 'sonarr'), '/movies/Alien', 'radarr'),
      ).rejects.toThrow(/must be/);
      await expect(
        service.plan(root, '/movies/Alien', 'radarr'),
      ).rejects.toThrow(/must be/);
    });

    it('refuses a root of / or one that overlaps the library or an arr root folder', async () => {
      process.env.REVIEW_RECYCLE_BIN_ROOT = '/';
      await expect(
        service.plan('/radarr', '/movies/Alien', 'radarr'),
      ).rejects.toThrow(/not usable/);
      process.env.REVIEW_RECYCLE_BIN_ROOT = '/data';
      await expect(
        service.plan('/data/radarr', '/movies/Alien', 'radarr'),
      ).rejects.toThrow(/overlaps \/data\/library/);
      process.env.REVIEW_RECYCLE_BIN_ROOT = '/data/library/bin';
      await expect(
        service.plan('/data/library/bin/radarr', '/movies/Alien', 'radarr'),
      ).rejects.toThrow(/overlaps/);
      process.env.REVIEW_RECYCLE_BIN_ROOT = root;
      await expect(
        service.plan(bin, '/movies/Alien', 'radarr', [join(root, 'extra')]),
      ).rejects.toThrow(/overlaps/);
      await expect(
        service.plan(bin, '/movies/Alien', 'radarr', [sandbox]),
      ).rejects.toThrow(/overlaps/);
    });

    it('refuses a bin that is a link', async () => {
      rmSync(join(root, 'sonarr'), { recursive: true });
      symlinkSync(outside, join(root, 'sonarr'));
      await expect(
        service.plan(join(root, 'sonarr'), '/tv/Show', 'sonarr'),
      ).rejects.toThrow(/has a link on its path/);
    });

    it('refuses a root that is, or sits behind, a link', async () => {
      const link = join(sandbox, 'bin-link');
      symlinkSync(root, link);
      process.env.REVIEW_RECYCLE_BIN_ROOT = link;
      await expect(
        service.plan(join(link, 'radarr'), '/tv/Show', 'radarr'),
      ).rejects.toThrow(/has a link on its path/);
    });

    it('refuses when a protected path is, by real path, the root or inside it', async () => {
      const alias = join(sandbox, 'library-alias');
      symlinkSync(root, alias);
      await expect(
        service.plan(bin, '/movies/Alien', 'radarr', [alias]),
      ).rejects.toThrow(/overlaps/);
      const inner = join(bin, 'inner');
      mkdirSync(inner);
      const innerAlias = join(sandbox, 'inner-alias');
      symlinkSync(inner, innerAlias);
      await expect(
        service.plan(bin, '/movies/Alien', 'radarr', [innerAlias]),
      ).rejects.toThrow(/overlaps/);
    });

    it.each([
      ['an empty bin', ''],
      ['a blank bin', '   '],
      ['a bin with a parent step', `${root}/radarr/../radarr`],
    ])('refuses when the arr reports %s', async (_what, reported) => {
      await expect(
        service.plan(reported, '/movies/Alien', 'radarr'),
      ).rejects.toThrow(/must be/);
    });

    it('refuses a malformed bin setting', async () => {
      await expect(
        service.plan(undefined as unknown as string, '/movies/Alien', 'radarr'),
      ).rejects.toThrow(/must be/);
    });

    it.each([
      '/data/library/movies/../Alien',
      '/data/library/movies/./Alien',
      '/data/library//movies/Alien',
      '/data/library/movies/Alien//',
    ])('refuses a non-canonical arr path (%s)', async (titlePath) => {
      await expect(service.plan(bin, titlePath, 'radarr')).rejects.toThrow(
        /not a canonical POSIX path/,
      );
    });

    it('refuses a bin that is not mounted', async () => {
      rmSync(bin, { recursive: true });
      await expect(
        service.plan(bin, '/movies/Alien', 'radarr'),
      ).rejects.toThrow(/not readable here/);
    });

    it('refuses when the bin already holds a folder of that name', async () => {
      moved('Alien (1979)');
      await expect(
        service.plan(bin, '/movies/Alien (1979)', 'radarr'),
      ).rejects.toThrow(/already holds/);
    });
  });

  describe('purge', () => {
    const quick = { timeoutMs: 150, intervalMs: 10 };
    const planned = async (name: string) =>
      service.plan(bin, `/data/library/movies/${name}`, 'radarr');


    it('removes only the one moved folder', async () => {
      const plan = await planned('Alien (1979)');
      const started = Date.now();
      const folder = moved('Alien (1979)');
      const sibling = moved('Aliens (1986)');
      const media = join(outside, 'keep.mkv');
      writeFileSync(media, 'data');

      await expect(service.purge(plan, started, quick)).resolves.toBe(folder);

      expect(existsSync(folder)).toBe(false);
      expect(existsSync(sibling)).toBe(true);
      expect(existsSync(bin)).toBe(true);
      expect(existsSync(media)).toBe(true);
    });

    it('waits for a folder that shows up a moment after the arr answered', async () => {
      const plan = await planned('Alien (1979)');
      const started = Date.now();
      setTimeout(() => moved('Alien (1979)'), 80);
      await expect(
        service.purge(plan, started, { timeoutMs: 3000, intervalMs: 10 }),
      ).resolves.toBe(join(bin, 'Alien (1979)'));
      expect(existsSync(join(bin, 'Alien (1979)'))).toBe(false);
    });

    it('deletes nothing and reports a moved folder that never appears', async () => {
      const plan = await planned('Alien (1979)');
      const sibling = moved('Aliens (1986)');
      await expect(service.purge(plan, Date.now(), quick)).rejects.toThrow(
        /not found in the recycle bin/,
      );
      expect(existsSync(sibling)).toBe(true);
    });

    it('does not retry on anything but a missing folder', async () => {
      const plan = await planned('Alien (1979)');
      const victim = moved('Precious', outside);
      symlinkSync(victim, join(bin, 'Alien (1979)'));
      const started = Date.now();
      await expect(
        service.purge(plan, started, { timeoutMs: 5000, intervalMs: 1000 }),
      ).rejects.toThrow(/not a plain directory/);
      expect(Date.now() - started).toBeLessThan(900);
      expect(existsSync(join(victim, 'movie.mkv'))).toBe(true);
    });

    it('refuses a folder older than the arr delete', async () => {
      const plan = await planned('Alien (1979)');
      const folder = moved('Alien (1979)');
      const old = new Date('2001-01-01');
      utimesSync(folder, old, old);
      await expect(service.purge(plan, Date.now(), quick)).rejects.toThrow(
        /older than the arr delete/,
      );
      expect(existsSync(folder)).toBe(true);
    });

    it('accepts a modification time within the second the delete started in', async () => {
      const plan = await planned('Alien (1979)');
      const folder = moved('Alien (1979)');
      const started = 1_800_000_000_500;
      const at = new Date(1_800_000_000_000);
      utimesSync(folder, at, at);
      await expect(service.purge(plan, started, quick)).resolves.toBe(folder);
    });

    it('does not need a stable device or inode number', async () => {
      const plan = await planned('Alien (1979)');
      const started = Date.now();
      const folder = moved('Alien (1979)');
      // Another directory with the same name and a fresh mtime is accepted:
      // the folder is identified by name, location and time, not by inode.
      rmSync(folder, { recursive: true });
      moved('Alien (1979)');
      await expect(service.purge(plan, started, quick)).resolves.toBe(folder);
    });

    it('refuses when the bin itself became a link', async () => {
      const plan = await planned('Alien (1979)');
      moved('Alien (1979)');
      const started = Date.now();
      const real = join(sandbox, 'real-bin');
      renameSync(bin, real);
      symlinkSync(real, bin);
      await expect(service.purge(plan, started, quick)).rejects.toThrow(
        /not a plain directory/,
      );
      expect(existsSync(join(real, 'Alien (1979)', 'movie.mkv'))).toBe(true);
    });

    it('reports a permission error as not removable and leaves the entry', async () => {
      const plan = await planned('Alien (1979)');
      const started = Date.now();
      const folder = moved('Alien (1979)');
      jest
        .mocked(rm)
        .mockRejectedValueOnce(
          Object.assign(new Error('denied'), { code: 'EACCES' }),
        );
      await expect(service.purge(plan, started, quick)).rejects.toThrow(
        'recycle bin entry not removable (permissions)',
      );
      expect(existsSync(folder)).toBe(true);
    });

    it('lets any other removal error through', async () => {
      const plan = await planned('Alien (1979)');
      const started = Date.now();
      moved('Alien (1979)');
      jest
        .mocked(rm)
        .mockRejectedValueOnce(
          Object.assign(new Error('disk'), { code: 'EIO' }),
        );
      await expect(service.purge(plan, started, quick)).rejects.toThrow('disk');
    });

    it('refuses a plan that points outside its bin', async () => {
      const plan = await planned('Alien (1979)');
      const victim = moved('Precious', outside);
      await expect(
        service.purge({ ...plan, folder: victim }, Date.now(), quick),
      ).rejects.toThrow(RecycleBinRefused);
      expect(existsSync(join(victim, 'movie.mkv'))).toBe(true);
    });

    it('refuses a plan that is not strictly inside a pinned bin', async () => {
      const plan = await planned('Alien (1979)');
      const victim = moved('Precious', outside);
      for (const bad of [
        { ...plan, bin: root, folder: join(root, 'Alien (1979)') },
        { ...plan, bin: outside, root: sandbox, folder: victim },
        { ...plan, name: '..', folder: join(bin, '..') },
        { ...plan, root: '/' },
      ])
        await expect(service.purge(bad, Date.now(), quick)).rejects.toThrow(
          /strictly inside a pinned recycle bin/,
        );
      expect(existsSync(join(victim, 'movie.mkv'))).toBe(true);
    });
  });
});
