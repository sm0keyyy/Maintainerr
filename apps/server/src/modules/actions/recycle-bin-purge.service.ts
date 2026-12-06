import { Injectable } from '@nestjs/common';
import { lstat, realpath, rm } from 'node:fs/promises';
import { posix } from 'node:path';
import { MaintainerrLogger } from '../logging/logs.service';

/** Where the arr recycle bins are mounted when REVIEW_RECYCLE_BIN_ROOT is unset. */
export const DEFAULT_RECYCLE_BIN_ROOT = '/data/recycle-bin';

/** The media library; no recycle bin may overlap it. */
const LIBRARY_ROOT = '/data/library';

/** A recycle bin folder that must not, or cannot, be removed. */
export class RecycleBinRefused extends Error {}

/**
 * The one folder an arr moves a deleted title into: `<root>/<arr>/<folder
 * name>`. Built by `plan` before the arr delete; `capture` and `purge` run
 * after it.
 */
export interface RecycleBinPlan {
  /** The recycle bin root, with symbolic links resolved. */
  root: string;
  /** The arr's own bin, `<root>/radarr` or `<root>/sonarr`. */
  bin: string;
  /** Name of the title's folder, exactly as the arr path spells it. */
  name: string;
  /** `bin/name`. */
  folder: string;
}

/** What the moved folder looked like right after the arr delete. */
export interface MovedFolder {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
}

/**
 * Frees disk space at once for a title the operator approved: after Radarr or
 * Sonarr move the title's folder into their recycle bin, this removes exactly
 * that folder from it.
 *
 * Each arr is pinned to `<REVIEW_RECYCLE_BIN_ROOT>/<radarr|sonarr>` (root
 * default /data/recycle-bin); an arr that reports any other bin is refused, as
 * is a root of `/` or one that overlaps the media library or an arr root
 * folder. The folder must be a plain directory directly in that bin, with no
 * symbolic link on the way down, and must be the same directory (device,
 * inode, modification time) that was there right after the arr delete.
 *
 * Residual race: Node has no openat/unlinkat on a directory handle, so a
 * process that can write to the bin could still swap the folder for a link
 * between the last lstat and `rm`. Nothing here can close that window; the bin
 * is expected to be writable only by the arr and this service.
 */
@Injectable()
export class RecycleBinPurgeService {
  constructor(private readonly logger: MaintainerrLogger) {
    logger.setContext(RecycleBinPurgeService.name);
  }

  private root(): string {
    const configured = process.env.REVIEW_RECYCLE_BIN_ROOT?.trim();
    return posix.resolve(configured || DEFAULT_RECYCLE_BIN_ROOT);
  }

  private inside(parent: string, child: string): boolean {
    return child.startsWith(parent === '/' ? '/' : `${parent}/`);
  }

  private overlaps(a: string, b: string): boolean {
    return a === b || this.inside(a, b) || this.inside(b, a);
  }

  private async existing(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  /**
   * Checks, before the arr deletes anything, that the title's moved folder can
   * be found and removed afterwards. Throws RecycleBinRefused when the bin the
   * arr reports is not its pinned bin, the root is unsafe or overlaps
   * `protectedPaths` (the arr's root folders), the title path is not a plain
   * POSIX path, the bin is not an existing real directory, or the bin already
   * holds a folder with the title's folder name (it could not be told apart
   * from the title's own after the move).
   */
  async plan(
    binPath: string,
    titlePath: string,
    arr: 'radarr' | 'sonarr',
    protectedPaths: string[] = [],
  ): Promise<RecycleBinPlan> {
    const root = this.root();
    if (root === '/' || !root.startsWith('/'))
      throw new RecycleBinRefused(`recycle bin root ${root} is not usable`);
    for (const path of [LIBRARY_ROOT, ...protectedPaths]) {
      const resolved = posix.resolve(path);
      if (this.overlaps(root, resolved))
        throw new RecycleBinRefused(
          `recycle bin root ${root} overlaps ${resolved}`,
        );
    }
    const pinned = posix.join(root, arr);
    if (binPath.replace(/\/+$/, '') !== pinned)
      throw new RecycleBinRefused(
        `${arr} reports recycle bin ${binPath}; it must be ${pinned}`,
      );

    if (
      !titlePath.startsWith('/') ||
      titlePath.includes('\\') ||
      titlePath !== titlePath.trim()
    )
      throw new RecycleBinRefused(
        `arr path ${JSON.stringify(titlePath)} is not a plain POSIX path`,
      );
    const name = posix.basename(titlePath);
    if (!name || name === '.' || name === '..' || name !== name.trim())
      throw new RecycleBinRefused(`no usable folder name in ${titlePath}`);

    let realRoot: string;
    let realBin: string;
    try {
      realRoot = await realpath(root);
      realBin = await realpath(pinned);
      if (realBin !== posix.join(realRoot, arr))
        throw new RecycleBinRefused(
          `recycle bin ${pinned} is a link or resolves elsewhere (${realBin})`,
        );
      for (const dir of [realRoot, realBin])
        if (!(await lstat(dir)).isDirectory())
          throw new RecycleBinRefused(`${dir} is not a directory`);
    } catch (error) {
      if (error instanceof RecycleBinRefused) throw error;
      throw new RecycleBinRefused(
        `recycle bin ${pinned} is not readable here (is it mounted?): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const folder = posix.join(realBin, name);
    if (await this.existing(folder))
      throw new RecycleBinRefused(
        `recycle bin already holds ${folder}; remove it first so the title's own folder can be told apart`,
      );
    return { root: realRoot, bin: realBin, name, folder };
  }

  /**
   * lstats the root, the bin and the folder: each must exist, be a real
   * directory and not a link. Returns the folder's stat.
   */
  private async walk(plan: RecycleBinPlan) {
    for (const dir of [plan.root, plan.bin]) {
      const stat = await lstat(dir, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new RecycleBinRefused(`${dir} is not a plain directory`);
    }
    let stat;
    try {
      stat = await lstat(plan.folder, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new RecycleBinRefused(
          `moved folder ${plan.folder} not found in the recycle bin`,
        );
      throw error;
    }
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      posix.dirname(plan.folder) !== plan.bin ||
      posix.basename(plan.folder) !== plan.name
    )
      throw new RecycleBinRefused(`${plan.folder} is not a plain directory`);
    return stat;
  }

  /**
   * Records the moved folder right after the arr delete returns, so `purge`
   * can tell it is still the same directory. Throws RecycleBinRefused when it
   * is missing or not a plain directory.
   */
  async capture(plan: RecycleBinPlan): Promise<MovedFolder> {
    const stat = await this.walk(plan);
    return { dev: stat.dev, ino: stat.ino, mtimeNs: stat.mtimeNs };
  }

  /**
   * Removes the folder `plan` named, only if it is still the directory
   * `capture` saw. Throws RecycleBinRefused, deleting nothing, when anything
   * differs.
   */
  async purge(plan: RecycleBinPlan, moved: MovedFolder): Promise<string> {
    const stat = await this.walk(plan);
    if (
      stat.dev !== moved.dev ||
      stat.ino !== moved.ino ||
      stat.mtimeNs !== moved.mtimeNs
    )
      throw new RecycleBinRefused(
        `${plan.folder} is no longer the folder the arr moved there`,
      );
    await rm(plan.folder, { recursive: true, force: false });
    if (await this.existing(plan.folder))
      throw new RecycleBinRefused(`${plan.folder} remains after removal`);
    this.logger.log(`Removed ${plan.folder} from the recycle bin`);
    return plan.folder;
  }
}
