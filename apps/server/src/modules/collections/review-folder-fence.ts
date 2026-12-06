import { MediaItem } from '@maintainerr/contracts';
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

const trim = (path: string): string => path.replace(/\/+$/, '');

const within = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(`${parent}/`);

const refuse = (reason: string): never => {
  throw new ReviewTargetRefused('not-deleted', reason);
};

/**
 * The arr deletes the whole bound folder, so before it does, that folder must
 * belong to this title alone. Refuses (nothing is sent) when the folder is, or
 * holds, a library root; sits outside every root; overlaps another arr title's
 * folder or holds its file; or holds a Plex title whose provider id differs.
 * Plex may see the library under another mount, so a Plex path counts as
 * inside the folder when it lies below it or has the folder's own name as a
 * path segment.
 */
export function assertFolderFence(input: FolderFenceInput): void {
  const { target, roots, neighbours, inventory } = input;
  const folder = trim(target.path);
  if (!folder.startsWith('/') || folder.includes('\\') || folder === '')
    return refuse(`arr folder ${target.path} is not a plain absolute path`);
  const libraryRoots = roots.map(trim).filter(Boolean);
  if (libraryRoots.length === 0) return refuse('the arr reports no root folder');
  const root = libraryRoots.find((candidate) => within(folder, candidate));
  if (root)
    return refuse(`arr folder ${folder} is, or holds, the library root ${root}`);
  if (!libraryRoots.some((candidate) => within(candidate, folder)))
    return refuse(`arr folder ${folder} is not inside an arr root folder`);

  for (const other of neighbours) {
    if (other.id === target.id) continue;
    const path = trim(other.path);
    if (path && (within(folder, path) || within(path, folder)))
      return refuse(
        `arr folder ${folder} overlaps the folder ${path} of another title (arr id ${other.id})`,
      );
    if (other.filePath && within(folder, other.filePath))
      return refuse(
        `arr folder ${folder} holds the file ${other.filePath} of another title (arr id ${other.id})`,
      );
  }

  const name = folder.slice(folder.lastIndexOf('/') + 1);
  for (const item of inventory) {
    const path = item.path ? trim(item.path.replace(/\\/g, '/')) : '';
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
