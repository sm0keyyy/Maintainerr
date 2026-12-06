import { Injectable } from '@nestjs/common';
import { lstat, realpath, rm } from 'node:fs/promises';
import { posix } from 'node:path';
import { MaintainerrLogger } from '../logging/logs.service';
import { canonicalArrPath } from './arr-path';

/** Where the arr recycle bins are mounted when REVIEW_RECYCLE_BIN_ROOT is unset. */
export const DEFAULT_RECYCLE_BIN_ROOT = '/data/recycle-bin';

/** The media library; no recycle bin may overlap it. */
const LIBRARY_ROOT = '/data/library';

const BINS = ['radarr', 'sonarr'];

/** A recycle bin folder that must not, or cannot, be removed. */
export class RecycleBinRefused extends Error {}

/**
 * The one folder an arr moves a deleted title into: `<root>/<arr>/<folder
 * name>`. Built by `plan` before the arr delete; `capture` and `purge` run
 * after it.
 */
export interface RecycleBinPlan {
  /** The recycle bin root; it and the bin contain no symbolic link. */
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
 * default /data/recycle-bin). An arr that reports an empty or different bin is
 * refused. Root and bin must be real directories whose paths contain no
 * symbolic link, the real root must not be `/`, and neither may equal, contain
 * or sit inside the media library or an arr root folder (compared both as
 * written and by real path). The folder must be a plain directory directly in
 * that bin, and the same directory (device, inode, modification time) that was
 * there right after the arr delete.
 *
 * Residual race: Node has no openat/unlinkat on a directory handle, so a
 * process that can write to the bin could still swap the folder for a link
 * between the last lstat and `rm`. Because the real parent is re-verified to
 * be the pinned bin immediately before `rm`, and the bin lies strictly inside
 * a root that cannot overlap the library, this can at worst remove another
 * recycle-bin entry, never library media.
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

  /** A protected path as written, and by real path when it exists here. */
  private async protectedForms(path: string): Promise<string[]> {
    const written = posix.resolve(path);
    try {
      return [written, await realpath(written)];
    } catch {
      return [written];
    }
  }

  /**
   * Checks, before the arr deletes anything, that the title's moved folder can
   * be found and removed afterwards. Throws RecycleBinRefused when the bin the
   * arr reports is empty or not its pinned bin, the root or bin is unsafe or
   * overlaps `protectedPaths` (the arr's root folders) or the library, the
   * title path is not a canonical POSIX path, the bin is not an existing real
   * directory, or the bin already holds a folder with the title's folder name
   * (it could not be told apart from the title's own after the move).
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
    const pinned = posix.join(root, arr);
    const reported = typeof binPath === 'string' ? binPath : '';
    if (reported.replace(/\/+$/, '') !== pinned)
      throw new RecycleBinRefused(
        `${arr} reports recycle bin ${JSON.stringify(reported)}; it must be ${pinned}`,
      );
    const protectedWritten = [LIBRARY_ROOT, ...protectedPaths].map((path) =>
      posix.resolve(path),
    );
    for (const path of protectedWritten)
      if (this.overlaps(root, path))
        throw new RecycleBinRefused(
          `recycle bin root ${root} overlaps ${path}`,
        );

    const canonical = canonicalArrPath(titlePath);
    if (canonical === null)
      throw new RecycleBinRefused(
        `arr path ${JSON.stringify(titlePath)} is not a canonical POSIX path`,
      );
    const name = posix.basename(canonical);
    if (!name || name !== name.trim())
      throw new RecycleBinRefused(`no usable folder name in ${titlePath}`);

    let realRoot: string;
    let realBin: string;
    try {
      realRoot = await realpath(root);
      realBin = await realpath(pinned);
    } catch (error) {
      throw new RecycleBinRefused(
        `recycle bin ${pinned} is not readable here (is it mounted?): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (realRoot === '/')
      throw new RecycleBinRefused('the real recycle bin root is /');
    if (realRoot !== root || realBin !== pinned)
      throw new RecycleBinRefused(
        `recycle bin ${pinned} has a link on its path (it resolves to ${realBin})`,
      );
    for (const path of (
      await Promise.all(protectedWritten.map((p) => this.protectedForms(p)))
    ).flat())
      if (this.overlaps(realRoot, path) || this.overlaps(realBin, path))
        throw new RecycleBinRefused(
          `recycle bin ${realBin} overlaps ${path}`,
        );
    for (const dir of [realRoot, realBin]) {
      const stat = await lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new RecycleBinRefused(`${dir} is not a plain directory`);
    }
    const folder = posix.join(realBin, name);
    if (await this.existing(folder))
      throw new RecycleBinRefused(
        `recycle bin already holds ${folder}; remove it first so the title's own folder can be told apart`,
      );
    return { root: realRoot, bin: realBin, name, folder };
  }

  /**
   * Hard bound: the plan must describe `<root>/<arr>/<name>` with the folder
   * strictly inside the bin and the bin strictly inside the root.
   */
  private assertBounded(plan: RecycleBinPlan): void {
    if (
      !BINS.includes(posix.basename(plan.bin)) ||
      posix.dirname(plan.bin) !== plan.root ||
      plan.root === '/' ||
      !plan.name ||
      plan.name.includes('/') ||
      plan.name === '.' ||
      plan.name === '..' ||
      plan.folder !== posix.join(plan.bin, plan.name)
    )
      throw new RecycleBinRefused(
        `${plan.folder} is not strictly inside a pinned recycle bin`,
      );
  }

  /**
   * lstats the root, the bin and the folder: each must exist, be a real
   * directory and not a link. Returns the folder's stat.
   */
  private async walk(plan: RecycleBinPlan) {
    this.assertBounded(plan);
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
    if (stat.isSymbolicLink() || !stat.isDirectory())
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
    // Last look before rm: the real parent is the real pinned bin, and the
    // target is a real directory, not a link.
    const parent = await realpath(posix.dirname(plan.folder));
    const target = await lstat(plan.folder);
    if (
      parent !== plan.bin ||
      target.isSymbolicLink() ||
      !target.isDirectory()
    )
      throw new RecycleBinRefused(
        `${plan.folder} does not resolve directly inside the recycle bin ${plan.bin}`,
      );
    await rm(plan.folder, { recursive: true, force: false });
    if (await this.existing(plan.folder))
      throw new RecycleBinRefused(`${plan.folder} remains after removal`);
    this.logger.log(`Removed ${plan.folder} from the recycle bin`);
    return plan.folder;
  }
}
