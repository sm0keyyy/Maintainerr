/**
 * Reads shared by every title of one run, each made at most once: the Plex
 * inventory, stored watch state, M18 protections, arr recycle-bin settings and
 * the Leaving soon children. A failed read stays failed for the run.
 */
export class RunReads {
  private readonly reads = new Map<string, Promise<unknown>>();

  get<T>(key: string, read: () => Promise<T> | T): Promise<T> {
    let pending = this.reads.get(key);
    if (pending === undefined) {
      pending = Promise.resolve().then(read);
      // Mark it handled here; each caller still sees the rejection.
      pending.catch(() => undefined);
      this.reads.set(key, pending);
    }
    return pending as Promise<T>;
  }
}
