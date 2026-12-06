import { TestBed } from '@suites/unit';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RecycleBinPlan,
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
    it('names the title folder directly inside the arr bin', async () => {
      await expect(
        service.plan(`${bin}/`, '/data/library/movies/The Matrix (1999)/'),
      ).resolves.toEqual({
        bin,
        name: 'The Matrix (1999)',
        folder: join(bin, 'The Matrix (1999)'),
      });
    });

    it('reads the folder name of a Windows-style arr path', async () => {
      const plan = await service.plan(bin, 'D:\\Movies\\Alien (1979)');
      expect(plan.name).toBe('Alien (1979)');
    });

    it.each(['/data/media', '/', '/tmp', '../recycle-bin', 'radarr'])(
      'refuses a bin that is not inside the configured root (%s)',
      async (reported) => {
        await expect(service.plan(reported, '/movies/Alien')).rejects.toThrow(
          RecycleBinRefused,
        );
      },
    );

    it('refuses a bin written with a parent-directory step', async () => {
      await expect(
        service.plan(`${root}/radarr/../../media`, '/movies/Alien'),
      ).rejects.toThrow(RecycleBinRefused);
    });

    it('refuses a bin whose link leads outside the root', async () => {
      symlinkSync(outside, join(root, 'sonarr'));
      await expect(
        service.plan(join(root, 'sonarr'), '/tv/Show'),
      ).rejects.toThrow(/outside the configured recycle bin/);
    });

    it('refuses a bin that is not mounted', async () => {
      rmSync(bin, { recursive: true });
      await expect(service.plan(bin, '/movies/Alien')).rejects.toThrow(
        /not readable here/,
      );
    });

    it.each(['', '/', '/movies/..', '..'])(
      'refuses a title path without a usable folder name (%j)',
      async (titlePath) => {
        await expect(service.plan(bin, titlePath)).rejects.toThrow(
          RecycleBinRefused,
        );
      },
    );

    it('refuses when the bin already holds a folder of that name', async () => {
      moved('Alien (1979)');
      await expect(
        service.plan(bin, '/movies/Alien (1979)'),
      ).rejects.toThrow(/already holds/);
    });
  });

  describe('purge', () => {
    const planFor = (name: string): RecycleBinPlan => ({
      bin,
      name,
      folder: join(bin, name),
    });

    it('removes only the one moved folder', async () => {
      const plan = await service.plan(bin, '/movies/Alien (1979)');
      const folder = moved('Alien (1979)');
      const sibling = moved('Aliens (1986)');
      const media = join(outside, 'keep.mkv');
      writeFileSync(media, 'data');

      await expect(service.purge(plan)).resolves.toBe(folder);

      expect(existsSync(folder)).toBe(false);
      expect(existsSync(sibling)).toBe(true);
      expect(existsSync(bin)).toBe(true);
      expect(existsSync(media)).toBe(true);
    });

    it('deletes nothing and reports a moved folder that is missing', async () => {
      const sibling = moved('Aliens (1986)');
      await expect(service.purge(planFor('Alien (1979)'))).rejects.toThrow(
        /not found in the recycle bin/,
      );
      expect(existsSync(sibling)).toBe(true);
    });

    it('does not follow a link that took the folder name', async () => {
      const victim = moved('Precious', outside);
      symlinkSync(victim, join(bin, 'Alien (1979)'));
      await expect(service.purge(planFor('Alien (1979)'))).rejects.toThrow(
        /not a plain directory/,
      );
      expect(existsSync(join(victim, 'movie.mkv'))).toBe(true);
    });

    it('refuses a plan that points outside its bin', async () => {
      const victim = moved('Precious', outside);
      await expect(
        service.purge({ bin, name: 'Precious', folder: victim }),
      ).rejects.toThrow(RecycleBinRefused);
      expect(existsSync(join(victim, 'movie.mkv'))).toBe(true);
    });
  });
});
