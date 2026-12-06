import { z } from 'zod'

export const reviewApprovalSchema = z.object({
  ids: z
    .array(z.string().min(1))
    .min(1)
    .max(500)
    .refine(
      (ids) => new Set(ids).size === ids.length,
      'Duplicate ids are not allowed',
    ),
})

/** Titles to keep forever: a global exclusion, so no rule or review lists them again. */
export const reviewKeepSchema = reviewApprovalSchema

/**
 * Ids of the `review_pending` rows (titles approved before approval deleted at
 * once) to delete now. Only these rows are touched.
 */
export const reviewDeleteNowSchema = z.object({
  ids: z
    .array(z.number().int().positive())
    .min(1)
    .max(500)
    .refine(
      (ids) => new Set(ids).size === ids.length,
      'Duplicate ids are not allowed',
    ),
})

export interface ReviewWatcher {
  userId: string
  name: string
  lastWatchedAt: string
}

/** A movie series (TMDB collection); every member is still ticked on its own. */
export interface ReviewGroup {
  id: string
  title: string
}

export interface ReviewCandidate {
  id: string
  title: string
  sizeBytes: number
  imdbRating: number | null
  lowRated: boolean
  addedAt: string
  lastWatchedAt: string | null
  watchers: ReviewWatcher[]
  /** Additive. Movies in the same TMDB collection share a group. */
  group?: ReviewGroup | null
  /** Additive. A 4K copy is a candidate like any other; never downgraded. */
  is4k?: boolean
}

export interface CollectionReview {
  collectionId: number
  reviewRequired: boolean
  action: number
  approvalAllowed: boolean
  candidates: ReviewCandidate[]
  unavailableIds: string[]
}

export type ReviewArrOutcome = 'deleted' | 'not-deleted' | 'uncertain'

/**
 * `scheduled` appears on old audit records only: approval used to put the
 * title in Plex "Leaving soon" with a delete date. It now deletes at once.
 */
export type ReviewDeletionStatus =
  ReviewArrOutcome | 'deleted-with-cleanup-failure' | 'scheduled'

export interface ReviewTitleIdentity {
  id: string
  title: string
  year: number | null
  sizeBytes: number
  arrService: 'radarr' | 'sonarr'
  arrSettingsId: number
  arrId: number
  plexIds: string[]
}

/** Seerr request/media cleanup after an arr delete. */
export type ReviewSeerrOutcome =
  'cleared' | 'no-entry' | 'failed' | 'not-configured' | 'no-tmdb-id'

export interface ReviewDeletionResult extends ReviewTitleIdentity {
  status: ReviewDeletionStatus
  providerId?: number
  path?: string
  seerr?: ReviewSeerrOutcome
  /** The folder removed from the arr recycle bin; absent when none applied. */
  purgedFolder?: string
  /** Why the recycle bin folder was not removed after the arr delete. */
  purgeError?: string
  at?: string
}

/**
 * What approving one title did. `deleted`: gone from the arr with its files,
 * its recycle bin folder and its Seerr entry. `saved`: a protection applied
 * (recent watch, playing, request, watchlist, exclusion); nothing was deleted.
 * `failed`: not deleted, or deleted from the arr but not fully cleaned up
 * (`arrDeleted` tells which); `reason` says why.
 */
export type ReviewApprovalOutcomeStatus = 'deleted' | 'saved' | 'failed'

export interface ReviewApprovalOutcome extends ReviewTitleIdentity {
  status: ReviewApprovalOutcomeStatus
  reason: string | null
  /** True once the arr delete request succeeded, whatever followed. */
  arrDeleted: boolean
  seerr: ReviewSeerrOutcome | null
  /** The folder removed from the arr recycle bin; null when none applied. */
  purgedFolder: string | null
  at: string
}

export interface ReviewApprovalResult {
  items: ReviewApprovalOutcome[]
}

/** Days a title stays in Plex "Leaving soon" before the arr delete. */
export const LEAVING_SOON_DAYS = 14

export type ReviewPendingStatus =
  | 'pending'
  | 'deleting'
  | 'saved'
  | 'cancelled'
  | 'deleted'
  | 'deleted-with-cleanup-failure'
  | 'not-deleted'
  | 'uncertain'

export interface ReviewPendingItem {
  id: number
  collectionId: number
  mediaServerId: string
  title: string
  year: number | null
  arrService: 'radarr' | 'sonarr'
  arrId: number
  providerId: number
  path: string
  sizeBytes: number
  approvedAt: string
  deleteAt: string
  status: ReviewPendingStatus
  resolvedAt: string | null
  /** Why the title was saved, blocked or not deleted; null when none. */
  note: string | null
  seerr: ReviewSeerrOutcome | null
}
