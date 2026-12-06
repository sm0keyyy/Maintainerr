import { Injectable } from '@nestjs/common';
import { lstat, realpath, rm } from 'node:fs/promises';
import { posix } from 'node:path';
import { MaintainerrLogger } from '../logging/logs.service';

/** Where the arr recycle bin is mounted when REVIEW_RECYCLE_BIN_ROOT is unset. */
export const DEFAULT_RECYCLE_BIN_ROOT = '/data/recycle-bin';

/** A recycle bin folder that must not, or cannot, be removed. */
export class RecycleBinRefused extends Error {}

/**
 * The one folder an arr moves a deleted title into: `<bin>/<folder name>`.
 * Built by `plan` before the arr delete, removed by `purge` after it.
 */
export interface RecycleBinPlan {
  /** The arr's recycle bin, with symbolic links resolved. */
  bin: string;
  /** Name of the title's folder, as the arr names it inside the bin. */
  name: string;
  /** `bin/name`. */
  folder: string;
}

/**
 * Frees disk space at once for a title the operator approved: after Radarr or
 * Sonarr move the title's folder into their recycle bin, this removes exactly
 * that folder from it. It never removes anything else, and refuses unless the
 * bin lies inside REVIEW_RECYCLE_BIN_ROOT (default /data/recycle-bin), the
 * folder sits directly in the bin, and neither is a link out of it.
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
   * be found and removed afterwards. Throws RecycleBinRefused when the bin
   * (as the arr reports it) is not an existing directory inside the allowed
   * root, or already holds a folder with the title's folder name (it could
   * not be told apart from the title's own after the move).
   */
  async plan(binPath: string, titlePath: string): Promise<RecycleBinPlan> {
    const reported = binPath.trim();
    if (!reported.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(reported))
      throw new RecycleBinRefused(
        `recycle bin ${binPath} is not an absolute path`,
      );
    const bin = posix.resolve(reported);
    const root = this.root();
    if (bin === '/' || !this.inside(root, bin))
      throw new RecycleBinRefused(
        `recycle bin ${bin} is not inside the configured recycle bin ${root}`,
      );
    const name = titlePath
      .trim()
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1);
    if (!name || name === '.' || name === '..')
      throw new RecycleBinRefused(`no folder name in ${titlePath}`);

    let realBin: string;
    try {
      realBin = await realpath(bin);
      const realRoot = await realpath(root);
      if (!this.inside(realRoot, realBin))
        throw new RecycleBinRefused(
          `recycle bin ${bin} resolves outside the configured recycle bin ${root}`,
        );
      if (!(await lstat(realBin)).isDirectory())
        throw new RecycleBinRefused(`recycle bin ${bin} is not a directory`);
    } catch (error) {
      if (error instanceof RecycleBinRefused) throw error;
      throw new RecycleBinRefused(
        `recycle bin ${bin} is not readable here (is it mounted?): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const folder = posix.join(realBin, name);
    if (await this.existing(folder))
      throw new RecycleBinRefused(
        `recycle bin already holds ${folder}; remove it first so the title's own folder can be told apart`,
      );
    return { bin: realBin, name, folder };
  }

  /**
   * Removes the folder `plan` named. Throws RecycleBinRefused, deleting
   * nothing, when it is missing, is not a plain directory, or no longer
   * resolves to a direct child of the bin.
   */
  async purge(plan: RecycleBinPlan): Promise<string> {
    let stat;
    try {
      stat = await lstat(plan.folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new RecycleBinRefused(
          `moved folder ${plan.folder} not found in the recycle bin`,
        );
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new RecycleBinRefused(`${plan.folder} is not a plain directory`);
    const real = await realpath(plan.folder);
    if (real !== plan.folder || posix.dirname(real) !== plan.bin)
      throw new RecycleBinRefused(
        `${plan.folder} does not resolve inside the recycle bin ${plan.bin}`,
      );
    await rm(plan.folder, { recursive: true, force: false });
    if (await this.existing(plan.folder))
      throw new RecycleBinRefused(`${plan.folder} remains after removal`);
    this.logger.log(`Removed ${plan.folder} from the recycle bin`);
    return plan.folder;
  }
}
