import { TestBed } from '@suites/unit';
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

  describe('capture and purge', () => {
    const planned = async (name: string) =>
      service.plan(bin, `/data/library/movies/${name}`, 'radarr');

    it('removes only the one moved folder', async () => {
      const plan = await planned('Alien (1979)');
      const folder = moved('Alien (1979)');
      const sibling = moved('Aliens (1986)');
      const media = join(outside, 'keep.mkv');
      writeFileSync(media, 'data');

      const seen = await service.capture(plan);
      await expect(service.purge(plan, seen)).resolves.toBe(folder);

      expect(existsSync(folder)).toBe(false);
      expect(existsSync(sibling)).toBe(true);
      expect(existsSync(bin)).toBe(true);
      expect(existsSync(media)).toBe(true);
    });

    it('deletes nothing and reports a moved folder that is missing', async () => {
      const plan = await planned('Alien (1979)');
      const sibling = moved('Aliens (1986)');
      await expect(service.capture(plan)).rejects.toThrow(
        /not found in the recycle bin/,
      );
      expect(existsSync(sibling)).toBe(true);
    });

    it('refuses a folder swapped for another directory after the capture', async () => {
      const plan = await planned('Alien (1979)');
      const folder = moved('Alien (1979)');
      const seen = await service.capture(plan);
      rmSync(folder, { recursive: true });
      const replacement = moved('Alien (1979)');
      await expect(service.purge(plan, seen)).rejects.toThrow(
        /no longer the folder the arr moved/,
      );
      expect(existsSync(join(replacement, 'movie.mkv'))).toBe(true);
    });

    it('refuses a folder whose modification time changed after the capture', async () => {
      const plan = await planned('Alien (1979)');
      const folder = moved('Alien (1979)');
      const seen = await service.capture(plan);
      utimesSync(folder, new Date('2001-01-01'), new Date('2001-01-01'));
      await expect(service.purge(plan, seen)).rejects.toThrow(
        /no longer the folder/,
      );
      expect(existsSync(folder)).toBe(true);
    });

    it('does not follow a link that took the folder name', async () => {
      const plan = await planned('Alien (1979)');
      const victim = moved('Precious', outside);
      symlinkSync(victim, join(bin, 'Alien (1979)'));
      await expect(service.capture(plan)).rejects.toThrow(
        /not a plain directory/,
      );
      expect(existsSync(join(victim, 'movie.mkv'))).toBe(true);
    });

    it('refuses when the bin itself became a link after the capture', async () => {
      const plan = await planned('Alien (1979)');
      moved('Alien (1979)');
      const seen = await service.capture(plan);
      const real = join(sandbox, 'real-bin');
      renameSync(bin, real);
      symlinkSync(real, bin);
      await expect(service.purge(plan, seen)).rejects.toThrow(
        /not a plain directory/,
      );
      expect(existsSync(join(real, 'Alien (1979)', 'movie.mkv'))).toBe(true);
    });

    it('refuses a plan that points outside its bin', async () => {
      const plan = await planned('Alien (1979)');
      const victim = moved('Precious', outside);
      const seen = { dev: BigInt(0), ino: BigInt(0), mtimeNs: BigInt(0) };
      await expect(
        service.purge({ ...plan, folder: victim }, seen),
      ).rejects.toThrow(RecycleBinRefused);
      expect(existsSync(join(victim, 'movie.mkv'))).toBe(true);
    });

    it('refuses a plan that is not strictly inside a pinned bin', async () => {
      const plan = await planned('Alien (1979)');
      const victim = moved('Precious', outside);
      const seen = { dev: BigInt(0), ino: BigInt(0), mtimeNs: BigInt(0) };
      for (const bad of [
        { ...plan, bin: root, folder: join(root, 'Alien (1979)') },
        { ...plan, bin: outside, root: sandbox, folder: victim },
        { ...plan, name: '..', folder: join(bin, '..') },
        { ...plan, root: '/' },
      ])
        await expect(service.purge(bad, seen)).rejects.toThrow(
          /strictly inside a pinned recycle bin/,
        );
      expect(existsSync(join(victim, 'movie.mkv'))).toBe(true);
    });
  });
});
