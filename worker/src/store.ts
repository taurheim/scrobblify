/**
 * Storage layer: a minimal SQL interface plus the fencing primitives every
 * other module builds on.
 *
 * The interface exists so the worker can move off Cloudflare without a rewrite
 * (spec "Portability requirements"). D1's own binding satisfies it, and so does
 * a thin wrapper over `pg` or `better-sqlite3`. Nothing outside this file may
 * import a D1 type.
 */
import { MAX_JOB_COMPRESSED_BYTES } from './chunks';

export interface SqlResult {
  /**
   * Rows changed by the statement. Only ever compare it with zero: every CAS
   * checks it, and zero versus non-zero is reliable. It is not a count. D1
   * includes rows written by triggers (`schema/005_dormancy.sql`), so a
   * one-row state change reports 2. Use `RETURNING` when the number matters.
   */
  changes: number;
}

export interface Sql {
  all<T>(query: string, params?: unknown[]): Promise<T[]>;
  first<T>(query: string, params?: unknown[]): Promise<T | null>;
  run(query: string, params?: unknown[]): Promise<SqlResult>;
  /**
   * Statements applied together. D1 batches are atomic; a Postgres
   * implementation would use a transaction.
   */
  batch(statements: { query: string; params?: unknown[] }[]): Promise<SqlResult[]>;
}

export type JobState =
  /**
   * Row exists and owns a credential, but the blob is still uploading. Holds a
   * slot and is never scheduled. The credential has to be written in the same
   * statement as the row that owns it, or a crash leaves unreachable garbage
   * holding write access to someone's account — which is why the job row is
   * created here rather than at activation.
   */
  | 'pending'
  | 'active'
  | 'paused'
  /**
   * A take-back is reading the queue out. Not schedulable and not resumable:
   * the export names the tracks after the cursor, and the client cancels once
   * it has them, so anything sent between those two moments is both handed
   * back and already scrobbled. Checking quiescence without claiming it left
   * that window open to any other tab pressing Resume.
   *
   * `locked_until` doubles as the claim deadline, so an abandoned take-back
   * falls back to `paused` instead of stranding the job.
   */
  | 'exporting'
  | 'needs_reauth'
  | 'needs_attention'
  /**
   * Parked for `DORMANT_AFTER_SECONDS` with nobody coming back
   * (`src/housekeeping.ts`). The credential is deleted and `live_username`
   * cleared, so it cannot send, and it no longer holds a slot. The tracks are
   * kept: the user can still take them back, or reconnect if a slot is free.
   * Cancelled after `EXPIRE_AFTER_SECONDS` more.
   *
   * Not terminal. Its `import_id` still answers `known: true`, which keeps
   * stale browser copies of the queue blocked.
   */
  | 'dormant'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * States that consume one of the scarce concurrency slots.
 *
 * Parked states count, because a job sitting in `needs_reauth` still holds a
 * credential. They are released by the inactivity deadline, which moves them
 * to `dormant` (deliberately absent here) rather than by being excluded.
 */
export const SLOT_CONSUMING_STATES: JobState[] = [
  'pending',
  'active',
  'paused',
  'exporting',
  'needs_reauth',
  'needs_attention',
];

export function isTerminalJobState(state: JobState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

export type HandoffState =
  | 'issued'
  | 'exchanging'
  | 'pending_upload'
  | 'finalizing'
  | 'active'
  | 'failed'
  | 'reaped';

/** `active` has handed its queue to a job; `failed` and `reaped` never will. */
export const TERMINAL_HANDOFF_STATES: readonly HandoffState[] = ['active', 'failed', 'reaped'];

export function isTerminalHandoffState(state: HandoffState): boolean {
  return TERMINAL_HANDOFF_STATES.includes(state);
}

export interface JobRow {
  id: string;
  username: string;
  /**
   * Nullable mirror of `username`, NULLed on terminal states. A UNIQUE index
   * on it is what makes "one live job per user" a database guarantee rather
   * than a code convention — two tabs genuinely race here.
   */
  live_username: string | null;
  state: JobState;
  state_reason: string | null;
  generation: number;
  locked_until: number;
  session_key_ct: string | null;
  session_key_iv: string | null;
  algorithm_version: number;
  schema_version: number;
  manifest_key: string | null;
  total_tracks: number;
  cursor: number;
  scrobbled_count: number;
  failed_count: number;
  last_run_at: number;
  next_eligible_at: number;
  consecutive_failures: number;
  daily_window_start: number | null;
  daily_window_count: number;
  probing: number;
  /** Lowest synthetic scrobble second used so far. See `002_synthetic_floor.sql`. */
  synthetic_floor: number;
  /** Token identifying the take-back holding an `exporting` claim. */
  export_claim: string | null;
  /** State to restore when an `exporting` claim lapses or completes. */
  export_prev_state: string | null;
  /**
   * The browser-side queue this job was created from. NULL for jobs created
   * before migration 004, and for clients that do not send one.
   */
  import_id: string | null;
  created_at: number;
  updated_at: number;
  credential_expires_at: number;
  inactivity_deadline: number | null;
  /**
   * The parked state a `dormant` job left (`paused`, `needs_reauth`,
   * `needs_attention`); see `007_dormant_from.sql`. NULL otherwise, and for
   * jobs that went dormant before that migration.
   */
  dormant_from: string | null;
  completed_at: number | null;
  purge_after: number | null;
}

/**
 * A claim on a job. Holding one is *not* a guarantee of exclusivity — see
 * `acquireJob` — it is a token that makes this tick's writes rejectable once a
 * later tick has taken over.
 */
export interface JobLease {
  job: JobRow;
  generation: number;
}

/**
 * Thrown when a write is rejected because another tick has taken the job.
 * Callers should abandon the tick rather than retry: the job is someone else's
 * now, and retrying is exactly the interleaving fencing exists to prevent.
 */
export class FencedError extends Error {
  constructor(public readonly jobId: string, public readonly generation: number) {
    super(`Job ${jobId} is no longer held at generation ${generation}`);
    this.name = 'FencedError';
  }
}

/**
 * Atomically claims a job and bumps its fencing token.
 *
 * The CAS is what matters. A lease timestamp alone does not provide mutual
 * exclusion: a tick that stalls past `locked_until` keeps running, and its
 * in-flight writes can land after a second tick has claimed the job. By
 * bumping `generation` in the same statement that takes the lease, and
 * conditioning every subsequent write on that generation, a superseded tick's
 * writes are rejected instead of silently interleaving.
 *
 * `UPDATE ... RETURNING` keeps this to a single round trip and, more
 * importantly, to a single statement — reading then writing would reintroduce
 * the race this is meant to close.
 *
 * Returns null when another tick won the race.
 */
export async function acquireJob(
  sql: Sql,
  jobId: string,
  nowSec: number,
  leaseSeconds: number,
): Promise<JobLease | null> {
  const rows = await sql.all<JobRow>(
    `UPDATE jobs
        SET generation = generation + 1,
            locked_until = ?,
            updated_at = ?
      WHERE id = ?
        AND locked_until < ?
        AND state = 'active'
      RETURNING *`,
    [nowSec + leaseSeconds, nowSec, jobId, nowSec],
  );
  if (rows.length === 0) {
    return null;
  }
  const job = rows[0];
  return { job, generation: job.generation };
}

/**
 * Claims a *paused* job so its unsettled batches can be reconciled.
 *
 * Pausing is not the same as being finished. A tick that lost its Last.fm
 * response leaves a batch in `sending`, and only reconciliation can decide
 * whether those scrobbles landed. But `acquireJob` requires `active`, and
 * `selectDueJobs` only returns `active`, so a job paused with a batch in that
 * state would never be looked at again — and `exportJob` refuses to export
 * while one exists, which would make "take my progress back" permanently
 * impossible without first resuming the very job the user is trying to stop.
 *
 * Fencing is identical to the normal path: the generation is bumped, so any
 * write from a superseded tick is rejected.
 */
/**
 * Job states a drain may reconcile from.
 *
 * All three are parked: the user has stopped the job, or it is waiting on
 * them. None of them send. Reconciling is read-only against Last.fm, so it is
 * safe from any of them — and restricting it to `paused` meant a job that
 * escalated to `needs_attention` while a batch was still `sending` could never
 * be drained, so its take-back sat at 409 `batch_in_flight` forever.
 *
 * Inlined into SQL rather than bound, because the list is a constant and
 * SQLite cannot bind an IN list.
 */
export const DRAINABLE_STATES = ['paused', 'needs_attention', 'needs_reauth', 'dormant'] as const;
const DRAINABLE_STATES_SQL = `('${DRAINABLE_STATES.join("', '")}')`;
const SWEPT_DRAINABLE_STATES_SQL = `('${DRAINABLE_STATES.filter((s) => s !== 'dormant').join("', '")}')`;

export async function acquireJobForDrain(
  sql: Sql,
  jobId: string,
  nowSec: number,
  leaseSeconds: number,
): Promise<JobLease | null> {
  const rows = await sql.all<JobRow>(
    `UPDATE jobs
        SET generation = generation + 1,
            locked_until = ?,
            updated_at = ?
      WHERE id = ?
        AND locked_until < ?
        AND state IN ${DRAINABLE_STATES_SQL}
      RETURNING *`,
    [nowSec + leaseSeconds, nowSec, jobId, nowSec],
  );
  if (rows.length === 0) {
    return null;
  }
  const job = rows[0];
  return { job, generation: job.generation };
}

/**
 * Parked jobs holding a batch old enough to be worth reconciling.
 *
 * The grace period is the caller's, so this stays honest about the fact that
 * "still sending" and "response lost" are indistinguishable until enough time
 * has passed.
 *
 * `dormant` jobs are only included on demand. They have no credential, so the
 * sweep can never settle their batches and would acquire the same jobs every
 * tick for nothing; only a take-back, which may abandon them, can.
 */
export async function selectDrainableJobs(
  sql: Sql,
  nowSec: number,
  staleBefore: number,
  limit: number,
  includeDormant = false,
): Promise<JobRow[]> {
  return sql.all<JobRow>(
    `SELECT j.* FROM jobs j
      WHERE j.state IN ${includeDormant ? DRAINABLE_STATES_SQL : SWEPT_DRAINABLE_STATES_SQL}
        AND j.locked_until < ?
        AND EXISTS (
          SELECT 1 FROM batches b
           WHERE b.job_id = j.id AND b.state = 'sending' AND b.sent_at <= ?
        )
      ORDER BY j.updated_at ASC
      LIMIT ?`,
    [nowSec, staleBefore, limit],
  );
}

/**
 * One job, if a take-back may drain it now: the same conditions as
 * `selectDrainableJobs` with `includeDormant`, asked about that job alone.
 *
 * Picking it out of the drainable jobs a sweep would take, the eight least
 * recently updated, refused it whenever eight others were waiting (#212), and
 * dormant ones, which the sweep never takes, collect there for 30 days.
 */
export async function selectDrainableJob(
  sql: Sql,
  jobId: string,
  nowSec: number,
  staleBefore: number,
): Promise<JobRow | null> {
  return sql.first<JobRow>(
    `SELECT j.* FROM jobs j
      WHERE j.id = ?
        AND j.state IN ${DRAINABLE_STATES_SQL}
        AND j.locked_until < ?
        AND EXISTS (
          SELECT 1 FROM batches b
           WHERE b.job_id = j.id AND b.state = 'sending' AND b.sent_at <= ?
        )`,
    [jobId, nowSec, staleBefore],
  );
}

/**
 * Runs an UPDATE against `jobs` conditioned on the lease still being current.
 *
 * Every write a tick makes must go through here (or carry the same
 * `AND generation = ?` predicate), or fencing is decorative.
 *
 * Terminal states are additionally protected. Fencing alone does not save
 * them: cancelling a job does *not* bump the generation, so a tick still
 * holding a valid lease would happily overwrite `cancelled` with `completed`
 * — telling the user their import finished when they had stopped it.
 */
export async function fencedJobUpdate(
  sql: Sql,
  lease: JobLease,
  setClause: string,
  params: unknown[],
): Promise<void> {
  const result = await sql.run(
    `UPDATE jobs SET ${setClause}
      WHERE id = ? AND generation = ?
        AND state NOT IN ('completed', 'failed', 'cancelled')`,
    [...params, lease.job.id, lease.generation],
  );
  if (result.changes === 0) {
    throw new FencedError(lease.job.id, lease.generation);
  }
}

/**
 * A statement guarded by the same predicate as `fencedJobUpdate`, for use
 * inside a `batch`.
 *
 * Writes to `batches`, `failures` and the cursor must commit together or not
 * at all. Issuing them as separate statements leaves a window in which the
 * batch is recorded as settled while the cursor still points at its start —
 * and the next tick then re-sends all 50 entries, every tick, forever.
 */
export function fencedStatement(
  lease: JobLease,
  query: string,
  params: unknown[],
): { query: string; params: unknown[] } {
  return { query, params: [...params, lease.job.id, lease.generation] };
}

/**
 * The guard clause dependent tables use to inherit the job's fence.
 *
 * A row in `batches` or `failures` belongs to a job, so conditioning its write
 * on that job's generation is what stops a superseded tick's delayed write
 * from resurrecting a batch a newer tick has already reconciled.
 */
export const FENCE_PREDICATE = `job_id IN (
  SELECT id FROM jobs
   WHERE id = ? AND generation = ?
     AND state NOT IN ('completed', 'failed', 'cancelled')
)`;

/**
 * Applies statements atomically, failing loudly if the lease was lost.
 *
 * The sentinel is what makes fencing detectable: `batch` reports rows changed
 * per statement, so a sentinel that changed nothing means the fence predicate
 * did not hold, and because D1 batches are transactional none of the other
 * statements took effect either.
 */
export async function fencedBatch(
  sql: Sql,
  lease: JobLease,
  nowSec: number,
  statements: { query: string; params?: unknown[] }[],
): Promise<void> {
  const sentinel = {
    query: `UPDATE jobs SET updated_at = ?
             WHERE id = ? AND generation = ?
               AND state NOT IN ('completed', 'failed', 'cancelled')`,
    params: [nowSec, lease.job.id, lease.generation],
  };
  const results = await sql.batch([...statements, sentinel]);
  if (results.length === 0 || results[results.length - 1].changes === 0) {
    throw new FencedError(lease.job.id, lease.generation);
  }
}

/**
 * Extends a lease mid-tick. A long batch must not let its lease lapse while it
 * is still making progress, because that invites a second tick to take over and
 * duplicate work that is about to succeed.
 */
export async function renewLease(
  sql: Sql,
  lease: JobLease,
  nowSec: number,
  leaseSeconds: number,
): Promise<void> {
  await fencedJobUpdate(sql, lease, 'locked_until = ?, updated_at = ?', [
    nowSec + leaseSeconds,
    nowSec,
  ]);
}

/**
 * Releases a lease so the job is immediately eligible again, without bumping
 * the generation — this tick is done, but it was never superseded.
 */
export async function releaseJob(
  sql: Sql,
  lease: JobLease,
  nowSec: number,
  nextEligibleAt: number,
): Promise<void> {
  await fencedJobUpdate(
    sql,
    lease,
    'locked_until = 0, last_run_at = ?, next_eligible_at = ?, updated_at = ?',
    [nowSec, nextEligibleAt, nowSec],
  );
}

/**
 * Selects due jobs in round-robin order.
 *
 * Ordering by `last_run_at` ascending rather than by creation is deliberate:
 * FIFO would let a single 100k import starve every job behind it for a month.
 *
 * This deliberately returns candidates rather than claiming them. Claiming is
 * `acquireJob`, one at a time, so that losing a race costs one job rather than
 * the whole tick.
 */
export async function selectDueJobs(
  sql: Sql,
  nowSec: number,
  limit: number,
): Promise<JobRow[]> {
  return sql.all<JobRow>(
    `SELECT * FROM jobs
      WHERE state = 'active'
        AND next_eligible_at <= ?
        AND locked_until < ?
      ORDER BY last_run_at ASC
      LIMIT ?`,
    [nowSec, nowSec, limit],
  );
}

/**
 * How long an already-spent second stays worth repeating when the sender is
 * *this worker*, which puts it out within seconds of deciding.
 *
 * The full margin Last.fm's 14 days allows for a request that might sit in a
 * retry queue, and no more — the same bound `WINDOW_SECONDS` draws for a
 * freshly minted second, for the same reason. Anything tighter refuses to
 * repeat a tuple Last.fm would still have deduplicated, and mints a new one
 * instead: a visible second copy of a play that was already there.
 */
export const REPEATABLE_WINDOW_SECONDS = 13 * 86400;

/**
 * The same question asked on behalf of a *browser*, which may not get to the
 * track for a day or more after being handed it.
 *
 * A repeat that expires in the browser's hands cannot be stored under any
 * second, and is recorded as a named failure — which is a lost play if the
 * original send never landed. So this one carries a margin the immediate case
 * does not need: erring short costs a possible duplicate the user can delete,
 * erring long costs a play nobody can recover.
 */
export const REPEATABLE_HANDOFF_WINDOW_SECONDS = 12 * 86400;

export interface RepeatableSecond {
  sec: number;
  artist: string;
  track: string;
}

/**
 * The seconds this job already spent on sends whose answer never came back.
 *
 * A batch row is written *before* the POST, so a spent second whose outcome is
 * not terminal is precisely the case where the request may have reached
 * Last.fm and the answer was lost. Re-sending those tracks under a fresh
 * second turns "may already be stored" into "is now stored twice", because
 * Last.fm deduplicates on the whole (artist, track, timestamp) tuple.
 * Repeating the identical second instead is a no-op if the original landed and
 * a normal scrobble if it did not.
 *
 * **This is deliberately not a question about the batch's state.** It was, and
 * that was a bug: only `abandoned` batches were read, so an entry Last.fm
 * never echoed sat in a `settled` batch and was re-sent under a new second.
 * Reconciliation makes it worse — it writes `reconciled`, and its `unknown` is
 * the name-rewrite case, which is exactly a play that may be stored under a
 * name we cannot match. Neither state is ever revisited by `reconcile`, which
 * selects only `sending`, so nothing downstream would have caught it.
 *
 * So every batch is read, and the entries that need repeating are picked out
 * of it:
 *
 * - `abandoned` and `sending`: no answer exists for any entry, so all of them.
 * - anything settled: only the entries recorded `unknown`.
 *
 * `capped` and `bad_timestamp` are pointedly excluded. Last.fm told us it did
 * *not* store those, so there is nothing to deduplicate against, and pinning
 * them to an ageing second only risks the repeat expiring — which is read as
 * our assignment being wrong and parks the job for a human.
 *
 * Read by both senders — the scheduler, when a job resumes over its own
 * unresolved batch, and the export, when handing those tracks to the browser.
 * It has to hold on both sides, or the guarantee is only as strong as
 * whichever of them happens to send next.
 *
 * The names are carried so the caller can check the second against the track it
 * is about to land on. `AssignedTrack.index` is batch-relative when minted and
 * rebased before it is stored; if that rebase ever regresses, every second here
 * would point at the wrong track, which writes plays the user never had.
 *
 * `stale` names the indices whose second is past repeating. They are not
 * silently dropped: a caller that re-sends them under a new second is taking a
 * duplicate risk it has to be able to report.
 *
 * `maxAgeSec` is the caller's, not this function's, because the two senders are
 * not asking the same question. This worker sends within seconds of deciding; a
 * browser handed the same second may not reach it for days. See the two
 * constants above.
 */
export async function unresolvedSeconds(
  sql: Sql,
  jobId: string,
  nowSec: number,
  maxAgeSec: number,
): Promise<{ repeatable: Map<number, RepeatableSecond>; stale: Set<number> }> {
  const rows = await sql.all<{ state: string; assigned_timestamps: string; outcomes: string | null }>(
    'SELECT state, assigned_timestamps, outcomes FROM batches WHERE job_id = ?',
    [jobId],
  );
  const repeatable = new Map<number, RepeatableSecond>();
  const stale = new Set<number>();
  rows.forEach((row) => {
    let parsed: any;
    try {
      parsed = JSON.parse(row.assigned_timestamps);
    } catch {
      // Unreadable. There is no index here to repeat *or* to warn about, so it
      // can only be left alone; see the callers, which say so to the user.
      return;
    }
    if (!Array.isArray(parsed)) { return; }
    /*
      Which indices in this batch still have no answer.
      `null` means "every entry", used where no response was ever parsed.
    */
    let unresolvedIdx: Set<number> | null = null;
    if (row.state !== 'abandoned' && row.state !== 'sending') {
      unresolvedIdx = new Set<number>();
      let outcomes: any;
      try {
        outcomes = JSON.parse(row.outcomes || 'null');
      } catch {
        outcomes = null;
      }
      /*
        A settled batch with no readable outcomes cannot be interrogated per
        entry. It was written by the path that records them, so this is
        corruption rather than a state — and the safe reading of "I know a
        second was spent and cannot tell you what happened" is that every
        entry may need repeating.
      */
      if (!Array.isArray(outcomes)) {
        unresolvedIdx = null;
      } else {
        outcomes.forEach((o) => {
          const idx = o && Number(o.i);
          if (Number.isFinite(idx) && o.s === 'unknown') {
            unresolvedIdx!.add(idx);
          }
        });
      }
    }
    parsed.forEach((v) => {
      const idx = v && Number(v.index);
      const sec = v && Number(v.timestampSec);
      if (!Number.isFinite(idx)) { return; }
      if (unresolvedIdx !== null && !unresolvedIdx.has(idx)) { return; }
      if (!Number.isFinite(sec) || sec <= 0 || nowSec - sec > maxAgeSec) {
        stale.add(idx);
        return;
      }
      /*
        A settled row keeps names only for entries it recorded `unknown`. One
        picked out here without them (its outcomes are unreadable) cannot be
        checked against the track it would land on, and a repeat that cannot
        be checked is exactly what the name check exists to refuse.
      */
      if (typeof v.artist !== 'string' || typeof v.track !== 'string') {
        stale.add(idx);
        return;
      }
      /*
        Keyed per index, and the earliest survives.

        One index legitimately appears in more than one row now: the batch that
        first spent a second on it and every retry that repeated that second.
        They agree, so the choice rarely matters — but where they disagree, the
        earliest is the one every later send was supposed to have inherited.
        Settling on it converges the index back onto a single tuple instead of
        leaving two candidates no reader can choose between.
      */
      const prior = repeatable.get(idx);
      if (prior === undefined || sec < prior.sec) {
        repeatable.set(idx, {
          sec,
          artist: String(v.artist ?? ''),
          track: String(v.track ?? ''),
        });
      }
    });
  });
  // An index with a repeatable second is not uncertain, whatever some older
  // row says about it.
  repeatable.forEach((_v, idx) => stale.delete(idx));
  return { repeatable, stale };
}

/**
 * How many plays this job has put on each UTC day from `sinceDaySec` on, from
 * its own batch rows: the distinct seconds it spent there, keyed by the day's
 * start. Distinct, because a retry repeats its second. Entries Last.fm refused
 * still count, which only makes the budget smaller. Only rows sent since a day
 * began can hold one of its seconds: no send is stamped later than it went
 * out. A day with nothing sent is absent.
 *
 * For when Last.fm refuses to say how many a day holds (error 33). One query
 * for every day a batch touches, so a batch of real dates spread over two
 * weeks costs the tick's query budget one read rather than one per day (#211).
 */
export async function sentPerDay(
  sql: Sql,
  jobId: string,
  sinceDaySec: number,
): Promise<Map<number, number>> {
  const rows = await sql.all<{ assigned_timestamps: string }>(
    'SELECT assigned_timestamps FROM batches WHERE job_id = ? AND sent_at >= ?',
    [jobId, sinceDaySec],
  );
  const seconds = new Set<number>();
  rows.forEach((row) => {
    let parsed: any;
    try {
      parsed = JSON.parse(row.assigned_timestamps);
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) { return; }
    parsed.forEach((v) => {
      const sec = v && Number(v.timestampSec);
      if (Number.isFinite(sec) && sec >= sinceDaySec) {
        seconds.add(sec);
      }
    });
  });
  const perDay = new Map<number, number>();
  seconds.forEach((sec) => {
    const day = sec - (sec % 86400);
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  });
  return perDay;
}

export interface Control {
  paused: number;
  paused_reason: string | null;
  halted: number;
  halted_reason: string | null;
  breaker_open_until: number;
  breaker_trip_count: number;
  max_concurrent_jobs: number;
}

export async function readControl(sql: Sql): Promise<Control> {
  const row = await sql.first<Control>('SELECT * FROM control WHERE id = 1');
  if (!row) {
    throw new Error('control row missing; schema not initialised');
  }
  return row;
}

/**
 * Whether any work may run at all. Checked first on every tick so that flipping
 * the kill switch freezes jobs mid-flight rather than tearing them down.
 */
export function canRun(control: Control, nowSec: number): boolean {
  return !control.paused && !control.halted && control.breaker_open_until <= nowSec;
}

/**
 * Opens the global circuit breaker.
 *
 * Global, not per-job, because error 29 is documented as an *IP* limit and
 * every job shares one egress IP. Backing off a single job would leave the
 * others hammering the limit that is actually shared.
 *
 * `MAX(breaker_open_until, ?)` so a concurrent tick observing a worse rate
 * limit cannot have its longer backoff shortened by this one.
 */
export async function tripBreaker(
  sql: Sql,
  nowSec: number,
  backoffSeconds: number,
): Promise<void> {
  await sql.run(
    `UPDATE control
        SET breaker_open_until = MAX(breaker_open_until, ?),
            breaker_trip_count = breaker_trip_count + 1,
            breaker_last_tripped_at = ?,
            updated_at = ?
      WHERE id = 1`,
    [nowSec + backoffSeconds, nowSec, nowSec],
  );
}

/**
 * Halts every job. Reserved for error 26 (suspended API key), where retrying
 * makes the suspension worse and no job can succeed until a human intervenes.
 */
export async function haltGlobally(sql: Sql, nowSec: number, reason: string): Promise<void> {
  await sql.run(
    'UPDATE control SET halted = 1, halted_reason = ?, updated_at = ? WHERE id = 1',
    [reason, nowSec],
  );
}

/**
 * Counts jobs occupying a concurrency slot.
 *
 * Parked states count, because a job sitting in `needs_reauth` still holds a
 * credential and a slot. They are released by the inactivity deadline, not by
 * being ignored here.
 */
export async function countActiveSlots(sql: Sql): Promise<number> {
  const placeholders = SLOT_CONSUMING_STATES.map(() => '?').join(', ');
  const row = await sql.first<{ n: number }>(
    `SELECT COUNT(*) AS n FROM jobs WHERE state IN (${placeholders})`,
    SLOT_CONSUMING_STATES,
  );
  return row ? Number(row.n) : 0;
}

const SLOT_CONSUMING_STATES_SQL = `('${SLOT_CONSUMING_STATES.join("', '")}')`;

/**
 * Total slots committed: live jobs, plus handoffs that have not yet produced a
 * job row, as one SQL expression so a write can be conditioned on capacity in
 * the same statement that takes the slot. Checking first and writing second
 * lets two writers both see the last free slot.
 *
 * The `job_id IS NULL` predicate is what stops a handoff being counted twice.
 * Once the exchange succeeds the handoff owns a `pending` job, which the first
 * count already includes; counting both would halve real capacity.
 */
const COMMITTED_SLOTS_SQL = `(
  (SELECT COUNT(*) FROM jobs WHERE state IN ${SLOT_CONSUMING_STATES_SQL})
  + (SELECT COUNT(*) FROM handoffs
      WHERE state IN ('issued', 'exchanging', 'pending_upload', 'finalizing')
        AND job_id IS NULL))`;

/** True, inside SQL, while at least one concurrency slot is free. */
export const SLOT_AVAILABLE_SQL = `${COMMITTED_SLOTS_SQL}
  < (SELECT max_concurrent_jobs FROM control WHERE id = 1)`;

export async function countCommittedSlots(sql: Sql): Promise<number> {
  const row = await sql.first<{ n: number }>(`SELECT ${COMMITTED_SLOTS_SQL} AS n`);
  return row ? Number(row.n) : 0;
}

/**
 * Compressed bytes the blob database may be committed to (#198).
 *
 * Slots don't bound storage on their own: a `dormant` job frees its slot but
 * keeps its upload until it expires, so a take-back stays possible for the
 * 30 days promised. Admission is therefore also held to this: 50 full jobs
 * (`MAX_JOB_COMPRESSED_BYTES`) against the blob database's 500 MB, with room
 * left for the blob rows' own overhead.
 */
export const BLOB_STORAGE_BUDGET_BYTES = 400_000_000;

/**
 * Bytes the blob database holds or has promised, as one SQL expression so a
 * write can be conditioned on it in the statement that takes the storage.
 *
 * Every chunk row counts, whatever its job's state, until the sweep deletes
 * it: dormant jobs' uploads included. A handoff that may still upload (only
 * `pending_upload` can, and the two states before it lead there) holds a whole
 * job's cap, less what its job has already uploaded, which the first sum
 * counts. The cap rather than what the browser declares, because the cap is
 * what `uploadChunk` actually holds an upload to.
 */
const COMMITTED_STORAGE_SQL = `(
  COALESCE((SELECT SUM(compressed_bytes) FROM chunks), 0)
  + COALESCE((SELECT SUM(MAX(0, ${MAX_JOB_COMPRESSED_BYTES} - COALESCE(
        (SELECT SUM(c.compressed_bytes) FROM chunks c WHERE c.job_id = h.job_id), 0)))
      FROM handoffs h
     WHERE h.state IN ('issued', 'exchanging', 'pending_upload')), 0))`;

/** True, inside SQL, while one more job's whole upload fits the blob budget. */
export const STORAGE_AVAILABLE_SQL = `${COMMITTED_STORAGE_SQL} + ${MAX_JOB_COMPRESSED_BYTES}
  <= ${BLOB_STORAGE_BUDGET_BYTES}`;

/**
 * Plays the main database may keep batch rows for (#215).
 *
 * A settled batch row keeps about 84 bytes per sent play
 * (`compactSettledAssignment`, #159), in the main database rather than the
 * blob one, and a job keeps its rows for as long as it keeps its upload:
 * dormant ones included. Uploads compress to 20-30 bytes a play, so the blob
 * budget alone would admit retained jobs whose batch rows need several times
 * the main database's 500 MB. 3,000,000 plays is ~250 MB of settled rows,
 * leaving the rest for the rows that hold names (unsettled batches, failures),
 * job and handoff rows, chunk rows and the audit log. It is above 50 jobs of
 * `MAX_TRACKS_PER_JOB` (2,100,000), so slots stay the limit until dormant jobs
 * pile up.
 */
export const RETAINED_PLAYS_BUDGET = 3_000_000;

/** Every state whose job may still have batch rows coming or kept. */
const RETAINING_STATES_SQL = `('${[...SLOT_CONSUMING_STATES, 'dormant'].join("', '")}')`;

/**
 * Plays the main database holds or has promised batch rows for, as one SQL
 * expression like `COMMITTED_STORAGE_SQL`.
 *
 * A job counts its whole `total_tracks` while it isn't terminal, since that is
 * what its batch rows grow to, and after it ends until the blob sweep deletes
 * its chunks, which removes its batch rows in the same statement
 * (`deleteJobBlobs`). Jobs are found through the state index and the chunk
 * table, never by scanning every job row, which are kept for good. A handoff
 * that hasn't produced a job holds its declared `track_count`, which finalize
 * holds the upload to exactly; once it has a job, the job counts instead.
 */
const COMMITTED_PLAYS_SQL = `(
  COALESCE((SELECT SUM(total_tracks) FROM jobs
     WHERE id IN (SELECT id FROM jobs WHERE state IN ${RETAINING_STATES_SQL}
                  UNION SELECT job_id FROM chunks)), 0)
  + COALESCE((SELECT SUM(track_count) FROM handoffs
      WHERE state IN ('issued', 'exchanging', 'pending_upload', 'finalizing')
        AND job_id IS NULL), 0))`;

/**
 * What admission has left, for the capacity probe. Advisory: `reserveSlot`
 * checks the same expressions in the statement that takes the room.
 */
export async function admissionRoom(sql: Sql): Promise<{
  slotsUsed: number;
  storageAvailable: boolean;
  playsLeft: number;
}> {
  const row = await sql.first<{ slots: number; storage: number; plays: number }>(
    `SELECT ${COMMITTED_SLOTS_SQL} AS slots,
            (${STORAGE_AVAILABLE_SQL}) AS storage,
            ${COMMITTED_PLAYS_SQL} AS plays`,
  );
  return {
    slotsUsed: row ? Number(row.slots) : 0,
    storageAvailable: Boolean(row && Number(row.storage)),
    playsLeft: Math.max(0, RETAINED_PLAYS_BUDGET - (row ? Number(row.plays) : 0)),
  };
}

/**
 * Reserves a slot by inserting the handoff row.
 *
 * Reserved at preflight rather than at activation so capacity cannot fill
 * between a user authorising with Last.fm and their job going active — which
 * would strand a captured credential with nowhere to run.
 *
 * The uniqueness of `live_username` across *both* tables is what stops two tabs
 * starting two handoffs, and stops a handoff starting while a job already runs.
 * Returns false rather than throwing on contention, because "someone else got
 * there first" is an expected outcome the UI must explain, not an error.
 */
export async function reserveSlot(
  sql: Sql,
  handoff: {
    id: string;
    username: string;
    payloadDigest: string;
    trackCount: number;
    chunkCount: number;
    declaredBytes: number;
    algorithmVersion: number;
    /**
     * Identifies the browser-side queue this handoff was built from. Absent
     * from clients built before it existed, and from every row created before
     * migration 004 — see the note there on why "unknown" is a real answer
     * rather than a defect.
     */
    importId?: string | null;
  },
  nowSec: number,
  ttlSeconds: number,
  maxConcurrent: number,
): Promise<{ ok: true } | { ok: false; reason: 'at_capacity' | 'already_live' }> {
  /*
    A handoff chosen before the browser signed in has no username to lock.
    Its per-user check happens at the callback, once Last.fm says who it is,
    and until then it holds a capacity slot but no account.
  */
  const anonymous = handoff.username === '';
  if (!anonymous) {
    const live = await sql.first<{ n: number }>(
      'SELECT COUNT(*) AS n FROM handoffs WHERE live_username = ?',
      [handoff.username],
    );
    const liveJob = await sql.first<{ n: number }>(
      'SELECT COUNT(*) AS n FROM jobs WHERE live_username = ?',
      [handoff.username],
    );
    if ((live && Number(live.n) > 0) || (liveJob && Number(liveJob.n) > 0)) {
      return { ok: false, reason: 'already_live' };
    }
  }

  /*
    Capacity is checked in the insert itself: a count read first and an insert
    made second let two accounts' preflights both see the last free slot and
    both take it (#199). The same goes for blob storage (#198) and the main
    database's batch rows (#215), which dormant jobs keep holding after their
    slot is free. No row inserted means the service is full, and the user is
    told so the same way: it can't take another job until something ends.
  */
  let inserted: SqlResult;
  try {
    inserted = await sql.run(
      `INSERT INTO handoffs (
         id, state, username, live_username, payload_digest, track_count,
         chunk_count, declared_bytes, algorithm_version, exchange_attempts,
         import_id, created_at, updated_at, expires_at
       ) SELECT ?, 'issued', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?
          WHERE ${COMMITTED_SLOTS_SQL} < ?
            AND ${STORAGE_AVAILABLE_SQL}
            AND ${COMMITTED_PLAYS_SQL} + ? <= ${RETAINED_PLAYS_BUDGET}`,
      [
        handoff.id,
        handoff.username,
        anonymous ? null : handoff.username,
        handoff.payloadDigest,
        handoff.trackCount,
        handoff.chunkCount,
        handoff.declaredBytes,
        handoff.algorithmVersion,
        handoff.importId ?? null,
        nowSec,
        nowSec,
        nowSec + ttlSeconds,
        maxConcurrent,
        handoff.trackCount,
      ],
    );
  } catch (e) {
    // The unique index on live_username is the real arbiter; the count above is
    // only an early out. A tab that loses this race gets the same answer.
    return { ok: false, reason: 'already_live' };
  }
  if (inserted.changes === 0) {
    return { ok: false, reason: 'at_capacity' };
  }
  return { ok: true };
}

/**
 * Advances a handoff, but only from the state the caller expects.
 *
 * Duplicate callbacks are routine — link scanners, prefetchers, a user's second
 * tab — so every transition is a CAS. The loser of a race must return the
 * winner's outcome rather than performing a second `auth.getSession`, since the
 * token is single-use and the second call would fail.
 *
 * Terminal states clear `live_username`, releasing the slot and the uniqueness
 * constraint in the same statement that ends the handoff.
 */
export async function transitionHandoff(
  sql: Sql,
  id: string,
  from: HandoffState,
  to: HandoffState,
  nowSec: number,
  extraSet = '',
  extraParams: unknown[] = [],
): Promise<boolean> {
  const clearsSlot = isTerminalHandoffState(to) && to !== 'active';
  const liveClause = clearsSlot || to === 'active' ? ', live_username = NULL' : '';
  const result = await sql.run(
    `UPDATE handoffs
        SET state = ?, updated_at = ?${liveClause}${extraSet ? `, ${extraSet}` : ''}
      WHERE id = ? AND state = ?`,
    [to, nowSec, ...extraParams, id, from],
  );
  return result.changes > 0;
}
