/*
  What "Scrobble the rest locally" (the take-back of a server job's queue) may
  replace or disturb in this browser (#217).

  The take-back saves the job's remaining tracks into StateManager's single
  saved-progress slot. That slot may hold progress for another import, which
  used to be replaced without a word. Home now asks first (`takeBackConflict`),
  the user's answer travels with the take-back as the fingerprint of exactly
  the saved progress they agreed to replace, and the take-back saves only if
  the slot still holds that (`takeBackSaveAllowed`, applied as a
  compare-and-set). A copy of this job's own queue (handed over from here, or
  already condemned as a stale snapshot of it) is replaced as before: it is
  not resumable anyway, and the server's copy is the real one.

  It also clears this browser's handover records once the job is cancelled,
  which is right only for this job's records, so it doesn't start while
  another handover is being made or is unresolved (`takeBackOwnershipBlock`).
*/
import { savedFingerprint, ScrobbleState } from '@/services/StateManager';
import {
  handedOverImport, OwnershipMarker, QueueOwner, staleSnapshotRecord,
} from '@/services/BackgroundScrobbling';
import { progressOf } from '@/services/ProgressFileConflict';

export interface TakeBackContext {
  jobId: string;
  /** The import this browser handed over, from its record, if any. */
  handedOverImportId: string | null;
  /** The job a stale-snapshot record condemns a saved queue for, if any. */
  staleSnapshotJobId: string | null;
  /** The import id that condemned snapshot was saved under. */
  staleSnapshotImportId: string | null;
}

export { savedFingerprint };

function isThisJobsCopy(saved: ScrobbleState, ctx: TakeBackContext): boolean {
  const id = saved.importId || '';
  return (ctx.staleSnapshotJobId === ctx.jobId && id === (ctx.staleSnapshotImportId || ''))
    || (!!id && id === ctx.handedOverImportId);
}

/**
 * The saved progress a take-back would replace and should ask about, with its
 * counts, or null when there is none or it is this job's own copy.
 */
export function takeBackConflict(
  saved: ScrobbleState | null,
  ctx: TakeBackContext,
): { fingerprint: string; succeeded: number; total: number } | null {
  if (!saved || isThisJobsCopy(saved, ctx)) {
    return null;
  }
  const { succeeded, total } = progressOf(saved);
  return { fingerprint: savedFingerprint(saved), succeeded, total };
}

/**
 * Whether the take-back may write over `current` (the slot as it is at save
 * time): an empty slot, this job's own copy, or exactly the save the user
 * agreed to replace (`approved`). Anything saved since, by this tab or
 * another, was not agreed to.
 */
export function takeBackSaveAllowed(
  current: ScrobbleState | null,
  approved: string | null | undefined,
  ctx: TakeBackContext,
): boolean {
  return takeBackConflict(current, ctx) === null
    || (!!current && !!approved && savedFingerprint(current) === approved);
}

export type OwnershipBlock = 'handover_in_progress' | 'unresolved_other' | null;

/**
 * Whether another handover's records stand in the way: a tab freezing a queue
 * to hand it over right now, or a take-back of another job whose outcome this
 * browser hasn't learned. The take-back would overwrite or clear those
 * records, which are what keep that queue from being sent twice. An
 * unresolved *handover* doesn't count: it may be this job's own, which is
 * exactly what the take-back settles.
 */
export function takeBackOwnershipBlock(
  jobId: string,
  records: { owner: QueueOwner | null; unresolved: OwnershipMarker | null },
): OwnershipBlock {
  if (records.owner && records.owner.owner === 'freezing') {
    return 'handover_in_progress';
  }
  if (records.unresolved && records.unresolved.kind === 'job' && records.unresolved.id !== jobId) {
    return 'unresolved_other';
  }
  return null;
}

/** The context to decide with, from this browser's records. */
export function currentTakeBackContext(jobId: string, username: string | null): TakeBackContext {
  const record = handedOverImport(username);
  const stale = staleSnapshotRecord();
  return {
    jobId,
    handedOverImportId: record ? record.importId || null : null,
    staleSnapshotJobId: stale ? stale.jobId || null : null,
    staleSnapshotImportId: stale ? stale.importId || '' : null,
  };
}
