/**
 * A final check that failed for a reason the next day cannot change. `saved`:
 * someone watched, is playing or kept the title; `not-deleted`: the bound arr
 * target or its Plex mapping changed. Any other error is transient.
 */
export class ReviewTargetRefused extends Error {
  constructor(
    readonly outcome: 'saved' | 'not-deleted',
    message: string,
  ) {
    super(message);
  }
}
