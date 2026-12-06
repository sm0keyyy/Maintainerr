/**
 * The canonical form of a path an arr reports: absolute POSIX, no backslash,
 * NUL or edge whitespace, and no empty, `.` or `..` segment (so no `//`).
 * One trailing slash is dropped. Null when the path is not canonical; callers
 * refuse to act on such a path rather than compare a guess.
 */
export function canonicalArrPath(path: string): string | null {
  if (
    !path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path !== path.trim()
  )
    return null;
  const body = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  if (body === '/') return body;
  const segments = body.slice(1).split('/');
  return segments.some((part) => part === '' || part === '.' || part === '..')
    ? null
    : body;
}
