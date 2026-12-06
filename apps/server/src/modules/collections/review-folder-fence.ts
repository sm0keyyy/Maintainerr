import { MediaItem } from '@maintainerr/contracts';
import { canonicalArrPath } from '../actions/arr-path';
import { ReviewTarget } from '../actions/review-deletion';
import { ReviewTargetRefused } from './review-target-refused';

/** Another title the arr tracks: its folder and, for Radarr, its file. */
export interface FenceNeighbour {
  id: number;
  path: string;
  filePath?: string;
}

export interface FolderFenceInput {
  target: ReviewTarget;
  /** The arr's root folders. */
  roots: string[];
  /** Every other title the arr tracks. */
  neighbours: FenceNeighbour[];
  /** Every current Plex movie or show. */
  inventory: MediaItem[];
}

const within = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(`${parent}/`);

const refuse = (reason: string): never => {
  throw new ReviewTargetRefused('not-deleted', reason);
};

/** A canonical arr path, or a refusal: a path that cannot be compared safely. */
const canonical = (path: string, what: string): string =>
  canonicalArrPath(path) ??
  refuse(`${what} ${JSON.stringify(path)} is not a canonical absolute path`);

/**
 * The arr deletes the whole bound folder, so before it does, that folder must
 * belong to this title alone. Every arr path is first required to be
 * canonical (absolute, no `.`/`..`/empty segment, no backslash or edge
 * whitespace) and is compared in that form. Refuses (nothing is sent) when
 * the folder is, or holds, a library root; sits outside every root; overlaps
 * another arr title's folder or holds its file; or holds a Plex title whose
 * provider id differs. Plex may see the library under another mount, so a
 * Plex path counts as inside the folder when it lies below it or has the
 * folder's own name as a path segment.
 */
export function assertFolderFence(input: FolderFenceInput): void {
  const { target, roots, neighbours, inventory } = input;
  const folder = canonical(target.path, 'arr folder');
  if (folder === '/') return refuse('arr folder / is the filesystem root');
  if (roots.length === 0) return refuse('the arr reports no root folder');
  const libraryRoots = roots.map((root) => canonical(root, 'arr root folder'));
  const root = libraryRoots.find((candidate) => within(folder, candidate));
  if (root)
    return refuse(`arr folder ${folder} is, or holds, the library root ${root}`);
  if (!libraryRoots.some((candidate) => within(candidate, folder)))
    return refuse(`arr folder ${folder} is not inside an arr root folder`);

  for (const other of neighbours) {
    if (other.id === target.id) continue;
    if (other.path) {
      const path = canonical(other.path, `folder of arr title ${other.id}`);
      if (within(folder, path) || within(path, folder))
        return refuse(
          `arr folder ${folder} overlaps the folder ${path} of another title (arr id ${other.id})`,
        );
    }
    if (other.filePath) {
      const file = canonical(other.filePath, `file of arr title ${other.id}`);
      if (within(folder, file))
        return refuse(
          `arr folder ${folder} holds the file ${file} of another title (arr id ${other.id})`,
        );
    }
  }

  const name = folder.slice(folder.lastIndexOf('/') + 1);
  for (const item of inventory) {
    const path = item.path
      ? item.path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '')
      : '';
    if (!path) continue;
    if (!(within(folder, path) || `${path}/`.includes(`/${name}/`))) continue;
    const ids =
      target.kind === 'radarr' ? item.providerIds.tmdb : item.providerIds.tvdb;
    if (!ids?.includes(String(target.providerId)))
      return refuse(
        `arr folder ${folder} also holds the Plex title "${item.title}" (${item.id}), which has a different provider id`,
      );
  }
}
