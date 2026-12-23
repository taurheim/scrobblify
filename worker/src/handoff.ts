/**
 * The auth handoff.
 *
 * A full-page redirect to Last.fm destroys all in-memory state, so this is a
 * durable transaction rather than a function call. The ordering below is load
 * bearing: get it wrong and you either strand a permanent write credential with
 * no job to use it, or clear the client's state before the server can accept
 * the data.
 *
 *   preflight -> issued
 *   callback  -> exchanging -> pending_upload   (job row + credential created)
 *   finalize  -> finalizing -> active
 *
 * and the ways one is withdrawn: `abandonHandoff` (issued -> failed, no
 * session, nobody approved it), `withdrawUpload` (pending_upload -> failed
 * with its job cancelled, the handoff user's session, the upload failed) and
 * a second approval by the same account before any upload
 * (`withdrawIfApprovedAgain`, #182).
 *
 * Every transition is a compare-and-set from the expected prior state, because
 * duplicate callbacks are routine: link scanners, prefetchers and a user's
 * second tab all replay the URL.
 */
import {
  Sql,
  HandoffState,
  isTerminalHandoffState,
  readControl,
  reserveSlot,
  transitionHandoff,
} from './store';
import { LastFmClient } from './lastfm';
import {
  encryptCredential,
  normalizeUsername,
  randomId,
  sha256Hex,
  signHandoffState,
  verifyHandoffState,
} from './crypto';
import { importBudget } from '../../src/shared/lastfm/dailyCap';

/** How long a user has to complete the Last.fm round trip and upload. */
export const HANDOFF_TTL_SECONDS = 60 * 60;

/** Bounded retries for a stalled auth.getSession before giving up. */
const MAX_EXCHANGE_ATTEMPTS = 3;

/**
 * How long a callback that finds another one mid-exchange waits for it to
 * settle: past `auth.getSession`'s own 15s timeout (`REQUEST_TIMEOUT_MS` in
 * lastfm.ts) and the writes after it, so only a hung or vanished exchange
 * outlasts it. Polled every 250ms for the first 2s, then every second, to
 * stay well inside Workers Free's 50 queries per invocation.
 */
const EXCHANGE_SETTLE_MS = 20_000;
const EXCHANGE_SETTLE_FAST_POLL_MS = 250;
const EXCHANGE_SETTLE_FAST_FOR_MS = 2000;
const EXCHANGE_SETTLE_SLOW_POLL_MS = 1000;

/**
 * How many tokens other than the winner's one handoff asks Last.fm about
 * (`takeOverStalledExchange`, `withdrawIfApprovedAgain`). A replay used to
 * cost no Last.fm call at all, and anyone holding the state can send one with
 * any token, so each is counted in `exchange_attempts` (the claim counted
 * one) and refused past this. A genuine second approval needs one.
 */
const MAX_OTHER_TOKEN_EXCHANGES = 3;

/**
 * Pinned into every job created by this code. A worker that no longer
 * implements these semantics must refuse such a job rather than reinterpret it:
 * immutable bytes are not immutable behaviour.
 */
export const ALGORITHM_VERSION = 1;

/** 60-day credential TTL; admission control refuses jobs that cannot finish. */
export const CREDENTIAL_TTL_SECONDS = 60 * 86400;

export interface HandoffRow {
  id: string;
  state: HandoffState;
  username: string;
  live_username: string | null;
  payload_digest: string;
  track_count: number;
  chunk_count: number;
  declared_bytes: number;
  algorithm_version: number;
  job_id: string | null;
  exchange_attempts: number;
  /** SHA-256 of the Last.fm token that claimed the exchange; NULL before 006. */
  exchange_token_hash: string | null;
  failure_reason: string | null;
  import_id: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export interface PreflightRequest {
  /**
   * Empty when the browser chose the handover before signing in to Last.fm.
   * The handoff then adopts whichever account authorises it at the callback.
   */
  username: string;
  payloadDigest: string;
  trackCount: number;
  chunkCount: number;
  declaredBytes: number;
  /**
   * Stable identity of the browser-side queue. Optional because a cached
   * bundle built before this existed will keep omitting it, and refusing those
   * clients outright would break the feature for exactly the users least able
   * to notice why.
   */
  importId?: string | null;
}

export type PreflightResult =
  | { ok: true; handoffId: string; state: string; callbackUrl: string }
  | { ok: false; reason: 'at_capacity' | 'already_live' | 'too_large' | 'paused' };

/**
 * Scrobbles per day a job advances at: Last.fm's daily per-account limit less
 * the headroom left for the user's own listening, which is all the scheduler
 * sends into a day (see `shared/lastfm/dailyCap.ts`).
 */
export const TRACKS_PER_DAY = importBudget(0);

/**
 * The largest import one job accepts: what finishes inside the credential's
 * 60-day life.
 *
 * The blob store would hold more. test/jobsize.test.ts measures the worst-case
 * upload (every play distinct) at about 80 KB per 1,000 plays, so 89,000 fit
 * `MAX_JOB_COMPRESSED_BYTES` with 10% headroom. The limit stays here because
 * other costs grow with job size: a take-back's export exceeded Workers Free's
 * 50 D1 queries past ~21,000 tracks left (#158, fixed), and batch rows fill the
 * main database (#159): a settled row now keeps an index and a second per
 * answered entry, about 84 bytes a play, so 50 maximum jobs hold ~180 MB
 * against D1's 500 MB (test/scheduler.test.ts). Dormant jobs keep their rows
 * without a slot, so admission also holds every job's plays, retained ones
 * included, to `RETAINED_PLAYS_BUDGET` (#215). Whether to raise it is a
 * decision about that margin; the client already warns about imports longer
 * than 60 days.
 */
export const MAX_TRACKS_PER_JOB = TRACKS_PER_DAY * 60;

/**
 * Step 0: commit what we expect *before* redirecting.
 *
 * The signed state returned here is the only thing that makes later
 * verification possible. It is produced server-side because a value the browser
 * generates proves nothing about what the browser promised.
 *
 * The slot is reserved now rather than at activation, so capacity cannot fill
 * between a user authorising with Last.fm and their job going active — which
 * would leave a captured credential with nowhere to run.
 */
export async function preflight(
  sql: Sql,
  req: PreflightRequest,
  signingKey: string,
  callbackBase: string,
  nowSec: number,
): Promise<PreflightResult> {
  const control = await readControl(sql);
  if (control.paused || control.halted) {
    return { ok: false, reason: 'paused' };
  }
  if (req.trackCount <= 0 || req.trackCount > MAX_TRACKS_PER_JOB) {
    return { ok: false, reason: 'too_large' };
  }

  const username = normalizeUsername(req.username);
  const id = randomId();
  const reserved = await reserveSlot(
    sql,
    {
      id,
      username,
      payloadDigest: req.payloadDigest,
      trackCount: req.trackCount,
      chunkCount: req.chunkCount,
      declaredBytes: req.declaredBytes,
      algorithmVersion: ALGORITHM_VERSION,
      importId: req.importId ?? null,
    },
    nowSec,
    HANDOFF_TTL_SECONDS,
    control.max_concurrent_jobs,
  );
  if (!reserved.ok) {
    return { ok: false, reason: reserved.reason };
  }

  const state = await signHandoffState(
    { h: id, exp: nowSec + HANDOFF_TTL_SECONDS },
    signingKey,
  );

  // The `cb` value Last.fm receives must be URL-encoded as a whole. Last.fm
  // appends `?token=` or `&token=` to it, and an unencoded `&` here would let
  // our own state parameter bind to Last.fm's URL instead of ours and silently
  // disappear.
  const callbackUrl = `${callbackBase}?state=${encodeURIComponent(state)}`;
  return { ok: true, handoffId: id, state, callbackUrl };
}

export type CallbackResult =
  | {
    ok: true;
    handoffId: string;
    jobId: string;
    alreadyDone: boolean;
    /** The account the job writes to: Last.fm's spelling when just exchanged. */
    username: string;
  }
  | {
    ok: false;
    reason:
      | 'bad_state'
      | 'unknown'
      | 'expired'
      | 'username_mismatch'
      | 'already_live'
      | 'exchange_failed'
      /** The browser that preflighted it withdrew it (`abandonHandoff`). */
      | 'abandoned'
      /**
       * A replay of an exchanged handoff with a token other than the winner's.
       *
       * `retry` is the same refusal, for the case Last.fm answered one handoff
       * twice and this is the redirect the browser sees: the job the first
       * answer made is withdrawn (the token proves the same account, #244), so
       * the answer names a way back rather than a dead end. The session is
       * refused exactly as for `replay` (#157).
       */
      | 'replay'
      | 'retry'
      /** Ended while this exchange waited on Last.fm, by a second approval taking it over. */
      | 'superseded';
  };

/**
 * Step 2-3: consume the Last.fm token and create the job.
 *
 * Two things here are the most dangerous in the whole design.
 *
 * **The username check.** `auth.getSession` tells us which account the
 * credential controls. If it disagrees with the username recorded at preflight
 * — a user logged into a second account in another tab, or an attacker landing
 * their own callback — we would write one person's listening history into
 * someone else's account. The key is discarded and the handoff failed. A
 * handoff preflighted without a username has nothing to disagree with; it
 * adopts the account Last.fm names, unless that account already has a job.
 *
 * **Credential and owner are written together.** The encrypted session key is
 * inserted in the same batch as the job row that owns it. Writing the
 * credential first and failing before the row exists leaves unreachable
 * ciphertext holding permanent write access to a stranger's account. And
 * both land only while the handoff is still `exchanging`: one ended meanwhile
 * (by the reaper, or a second approval taking over a stalled exchange) gets
 * no job, and the key is discarded.
 *
 * `options.exchangeSettleMs` shortens the wait for another callback's
 * exchange, for tests.
 */
export async function handleCallback(
  sql: Sql,
  client: LastFmClient,
  params: { state: string; token: string },
  signingKey: string,
  credentialKey: string,
  nowSec: number,
  options: { exchangeSettleMs?: number } = {},
): Promise<CallbackResult> {
  const settleMs = options.exchangeSettleMs ?? EXCHANGE_SETTLE_MS;
  const verified = await verifyHandoffState(params.state, signingKey, nowSec);
  if (!verified || !params.token) {
    return { ok: false, reason: 'bad_state' };
  }

  const handoff = await sql.first<HandoffRow>('SELECT * FROM handoffs WHERE id = ?', [
    verified.h,
  ]);
  if (!handoff) {
    return { ok: false, reason: 'unknown' };
  }

  // A replayed callback must return the winner's outcome rather than calling
  // auth.getSession a second time: the token is single-use and the second call
  // would fail, turning a successful handoff into a reported error.
  //
  // But only to the same return. The state is in the authorise URL, so whoever
  // preflighted holds it, and the API answers this outcome with a session for
  // the handoff's account. A link the victim approved would otherwise give its
  // author that session for the price of any token (#157). Genuine duplicates
  // carry the token Last.fm sent, so they still get through. Another token
  // never gets a session; one Last.fm says is the same account's may only
  // withdraw a job nobody has started uploading to (#182).
  const tokenHash = await sha256Hex(new TextEncoder().encode(params.token));
  if (handoff.state !== 'issued') {
    return answerLateCallback(sql, client, handoff, params.token, tokenHash, nowSec, settleMs);
  }
  if (handoff.expires_at <= nowSec) {
    await failHandoff(sql, handoff.id, 'expired', nowSec);
    return { ok: false, reason: 'expired' };
  }

  // Claim the exchange, recording which token claimed it. The loser of this
  // CAS must not proceed.
  const claimed = await transitionHandoff(
    sql,
    handoff.id,
    'issued',
    'exchanging',
    nowSec,
    'exchange_attempts = exchange_attempts + 1, exchange_token_hash = ?',
    [tokenHash],
  );
  if (!claimed) {
    const current = await sql.first<HandoffRow>('SELECT * FROM handoffs WHERE id = ?', [
      handoff.id,
    ]);
    if (!current) {
      return { ok: false, reason: 'unknown' };
    }
    return answerLateCallback(sql, client, current, params.token, tokenHash, nowSec, settleMs);
  }

  let session: { sessionKey: string; username: string };
  try {
    session = await client.getSession(params.token);
  } catch (e) {
    // Leaving the row in `exchanging` would strand it, so decide now: a token
    // that cannot be exchanged is never exchangeable again.
    const attempts = handoff.exchange_attempts + 1;
    const reason = attempts >= MAX_EXCHANGE_ATTEMPTS ? 'exchange_failed' : 'exchange_error';
    await failHandoff(sql, handoff.id, reason, nowSec);
    return { ok: false, reason: 'exchange_failed' };
  }

  let username = handoff.username;
  if (handoff.username === '') {
    /*
      An anonymous handoff: the browser chose the handover before signing in,
      so it had no username to commit to and preflight could not refuse a user
      who already has a job running. Last.fm's answer is the only identity
      there is, so the per-user check happens here instead — before the key is
      kept — and a user who already holds the account slot is refused exactly
      as a second tab would have been at preflight. The key is discarded, as
      on a mismatch.

      The unique index on `live_username` is still the real arbiter: two
      anonymous handoffs exchanging for the same account at once both pass
      the read, and the loser's UPDATE throws.
    */
    username = normalizeUsername(session.username);
    if (!username) {
      // Nothing to adopt; never store a key against no account.
      await failHandoff(sql, handoff.id, 'exchange_failed', nowSec);
      return { ok: false, reason: 'exchange_failed' };
    }
    const held = await sql.first<{ n: number }>(
      `SELECT 1 AS n FROM jobs WHERE live_username = ?
        UNION ALL
       SELECT 1 AS n FROM handoffs WHERE live_username = ?
        LIMIT 1`,
      [username, username],
    );
    if (held) {
      await failHandoff(sql, handoff.id, 'already_live', nowSec);
      return { ok: false, reason: 'already_live' };
    }
    let adopted: { changes: number };
    try {
      adopted = await sql.run(
        `UPDATE handoffs SET username = ?, live_username = ?
          WHERE id = ? AND state = 'exchanging' AND username = ''`,
        [username, username, handoff.id],
      );
    } catch {
      await failHandoff(sql, handoff.id, 'already_live', nowSec);
      return { ok: false, reason: 'already_live' };
    }
    if (adopted.changes === 0) {
      return endedDuringExchange(sql, handoff.id);
    }
    /*
      Checked again now the handoff holds the name. Between the read above and
      the UPDATE, a sign-in could have re-attached a parked job to this
      account; it defers to a handoff holding the name, so from here on
      nothing else can take it.
    */
    const jobHeld = await sql.first<{ n: number }>(
      'SELECT 1 AS n FROM jobs WHERE live_username = ? LIMIT 1',
      [username],
    );
    if (jobHeld) {
      await failHandoff(sql, handoff.id, 'already_live', nowSec);
      return { ok: false, reason: 'already_live' };
    }
  } else if (normalizeUsername(session.username) !== normalizeUsername(handoff.username)) {
    // Discard the key. It is a working credential for an account that did not
    // ask for this, and it must not be persisted even momentarily.
    await failHandoff(sql, handoff.id, 'username_mismatch', nowSec);
    return { ok: false, reason: 'username_mismatch' };
  }

  const jobId = randomId();
  const encrypted = await encryptCredential(session.sessionKey, credentialKey, jobId);

  /*
    The handoff is claimed first and the job inserted only if that claim
    landed, in one transaction. A handoff ended while this exchange waited on
    Last.fm (the reaper, or a second approval taking over a stalled exchange)
    used to get the job anyway: `pending`, holding the key and the account,
    pointed at by nothing that would ever end it.
  */
  const created = await sql.batch([
    {
      query: `UPDATE handoffs
                 SET state = 'pending_upload', job_id = ?, updated_at = ?
               WHERE id = ? AND state = 'exchanging'`,
      params: [jobId, nowSec, handoff.id],
    },
    {
      query: `INSERT INTO jobs (
                id, username, live_username, state, generation, locked_until,
                session_key_ct, session_key_iv, algorithm_version, schema_version,
                total_tracks, cursor, scrobbled_count, failed_count,
                last_run_at, next_eligible_at, consecutive_failures,
                daily_window_count, probing, import_id, created_at, updated_at,
                credential_expires_at
              ) SELECT ?, ?, ?, 'pending', 0, 0, ?, ?, ?, 1, ?, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?, ?, ?
                 WHERE EXISTS (SELECT 1 FROM handoffs WHERE id = ? AND job_id = ? AND state = 'pending_upload')`,
      params: [
        jobId,
        username,
        username,
        encrypted.ciphertext,
        encrypted.iv,
        handoff.algorithm_version,
        handoff.track_count,
        // Copied, not referenced. The handoff row is reaped and its columns go
        // stale, but the question "was this queue handed over" has to stay
        // answerable for as long as the job's own record does.
        handoff.import_id ?? null,
        nowSec,
        nowSec,
        nowSec + CREDENTIAL_TTL_SECONDS,
        handoff.id,
        jobId,
      ],
    },
  ]);
  if (created[0].changes === 0) {
    // Ended meanwhile; nothing was stored, and the key goes out of scope here.
    return endedDuringExchange(sql, handoff.id);
  }

  return {
    ok: true, handoffId: handoff.id, jobId, alreadyDone: false, username: session.username,
  };
}

/** The answer for an exchange whose handoff stopped being `exchanging` under it. */
async function endedDuringExchange(sql: Sql, handoffId: string): Promise<CallbackResult> {
  const ended = await sql.first<HandoffRow>('SELECT * FROM handoffs WHERE id = ?', [handoffId]);
  if (!ended || ended.state !== 'failed') {
    return { ok: false, reason: 'bad_state' };
  }
  return { ok: false, reason: ended.failure_reason === 'reaped' ? 'expired' : 'superseded' };
}

/**
 * The winner's outcome for a replayed callback, if it presented the winner's
 * token.
 *
 * A row claimed before `exchange_token_hash` existed has no hash to compare
 * against, so it fails closed: its user signs in again rather than anyone
 * being handed a session on the strength of the state alone. Each callback
 * hashes a single-use token once, so comparing digests leaks nothing a timing
 * attack could use.
 */
function replayOutcome(handoff: HandoffRow, tokenHash: string): CallbackResult {
  if (!handoff.job_id || !handoff.exchange_token_hash || handoff.exchange_token_hash !== tokenHash) {
    return { ok: false, reason: 'replay' };
  }
  return {
    ok: true, handoffId: handoff.id, jobId: handoff.job_id, alreadyDone: true, username: handoff.username,
  };
}

/**
 * Answers a callback for a handoff that is no longer `issued`: a duplicate, a
 * second approval, or one arriving after the handoff ended.
 *
 * One still `exchanging` is waited for first. Answering `bad_state` at once
 * stranded the job the exchange went on to make exactly as a `replay` did
 * (#182), and turned a genuine duplicate's success into an error. One that
 * outlasts the wait is taken over if this callback can prove it is an
 * approval of the same handoff (`takeOverStalledExchange`); otherwise it is
 * left alone and this callback answers `bad_state`.
 */
async function answerLateCallback(
  sql: Sql,
  client: LastFmClient,
  found: HandoffRow,
  token: string,
  tokenHash: string,
  nowSec: number,
  settleMs: number,
): Promise<CallbackResult> {
  const read = () => sql.first<HandoffRow>('SELECT * FROM handoffs WHERE id = ?', [found.id]);
  let handoff: HandoffRow | null = found;
  // The account this callback's token was exchanged for, once asked: tokens are single-use.
  let provenAccount: string | null | undefined;
  const started = Date.now();
  while (handoff && handoff.state === 'exchanging' && Date.now() - started < settleMs) {
    const pollMs = Date.now() - started < EXCHANGE_SETTLE_FAST_FOR_MS
      ? EXCHANGE_SETTLE_FAST_POLL_MS
      : EXCHANGE_SETTLE_SLOW_POLL_MS;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, Math.min(pollMs, settleMs)); });
    // eslint-disable-next-line no-await-in-loop
    handoff = await read();
  }
  if (handoff && handoff.state === 'exchanging') {
    const takeover = await takeOverStalledExchange(sql, client, handoff, token, tokenHash, nowSec);
    if (takeover.answer) {
      return takeover.answer;
    }
    // Not ours to end, or it moved on while Last.fm was asked.
    provenAccount = takeover.account;
    handoff = await read();
  }
  if (!handoff) {
    return { ok: false, reason: 'unknown' };
  }
  if (handoff.job_id) {
    const outcome = replayOutcome(handoff, tokenHash);
    if (!outcome.ok) {
      // A second approval of the same account withdraws the job the first
      // answer made. That is the case the browser sees when Last.fm answers
      // one handoff twice, so the answer is `retry`, not a dead-end `replay`
      // (#244). Every other replay — a junk or other account's token, an
      // upload already running, the exchange-attempt bound — is refused as
      // before, with no session and no withdrawal.
      const withdrawn = await withdrawIfApprovedAgain(sql, client, handoff, token, nowSec, provenAccount);
      if (withdrawn) {
        return { ok: false, reason: 'retry' };
      }
    }
    return outcome;
  }
  // A failed handoff never becomes a job, whoever approves it later (#165).
  if (handoff.state === 'failed') {
    return { ok: false, reason: handoff.failure_reason === 'abandoned' ? 'abandoned' : 'exchange_failed' };
  }
  return { ok: false, reason: 'bad_state' };
}

/**
 * Ends an exchange that outlasted `EXCHANGE_SETTLE_MS`: its `auth.getSession`
 * hung past its own timeout, or its invocation is gone. Until the reaper, an
 * hour after preflight, it held the account (named) and counted as "on its
 * way" in `/import/:id`, and if it did finish it made a job whose session went
 * to a response nobody read: the browser waiting on this callback was left
 * with a `pending` job it could never upload to (#182).
 *
 * Only for a callback that proves it approved this handoff: the same token
 * (a duplicate of the stalled request), or another that Last.fm exchanges for
 * the handoff's account, or for any account while an anonymous handoff hasn't
 * adopted one. Junk or another account's token changes nothing. The new key,
 * if any, is discarded.
 *
 * Safe because an `exchanging` handoff has no job and no stored key yet, and
 * the exchange stores both only while the handoff is still `exchanging`
 * (`handleCallback`'s creation batch). So whichever lands first wins: this
 * failure, and the exchange then stores nothing; or the job, and this
 * compare-and-set fails and the caller answers as for any later callback.
 * Returns the answer for this callback when it took the exchange over, and
 * the account its token was exchanged for (null: refused, or past
 * `MAX_OTHER_TOKEN_EXCHANGES`; undefined: not asked), since the token can't
 * be exchanged again.
 */
async function takeOverStalledExchange(
  sql: Sql,
  client: LastFmClient,
  handoff: HandoffRow,
  token: string,
  tokenHash: string,
  nowSec: number,
): Promise<{ answer?: CallbackResult; account?: string | null }> {
  const sameToken = !!handoff.exchange_token_hash && handoff.exchange_token_hash === tokenHash;
  let account = '';
  if (!sameToken) {
    const exchanged = await exchangeOtherToken(sql, client, handoff.id, token);
    if (!exchanged) {
      return { account: null };
    }
    account = exchanged;
  }
  const failed = await failHandoff(
    sql,
    handoff.id,
    sameToken ? 'exchange_stalled' : 'duplicate_approval',
    nowSec,
    'exchanging',
    { ownedBy: sameToken ? undefined : account },
  );
  const proven = sameToken ? undefined : account;
  if (!failed) {
    return { account: proven };
  }
  return { answer: { ok: false, reason: sameToken ? 'exchange_failed' : 'replay' }, account: proven };
}

/**
 * Withdraws the job a handoff's first approval made, when a second approval
 * by the same account arrives before any of it is uploaded (#182).
 *
 * Last.fm can redirect one handoff twice with different tokens (the approval
 * given twice, two authorise pages approved). The first callback makes the
 * job and its session goes to a response the browser abandoned; the second
 * is the one the browser sees, and its token isn't the winner's, so it is a
 * `replay` and gets no session (#157). Nobody can then upload to that job,
 * but it holds the account (`/job/live`, the status page's "Uploading your
 * tracks…") and a capacity slot until reaped, an hour later.
 *
 * The token is the proof. Only one that Last.fm exchanges for the handoff's
 * own account counts, so the caller is the person who approved it; any other
 * token, an attacker's junk or another account's, changes nothing. The new
 * key is discarded: this only ever takes away.
 *
 * Only from `pending_upload`, and only while no chunk exists, checked in the
 * same statement that fails the handoff. A chunk means whoever holds the
 * session is uploading (another tab), and a finalize needs every chunk, so a
 * running or activating job is never touched. What remains is a session holder
 * that hasn't sent its first chunk yet: its upload is then refused and its
 * browser carries on locally, as after any failed upload.
 *
 * `provenAccount` is what this callback's token was already exchanged for
 * (null if Last.fm refused it or it wasn't asked): a token exchanges only
 * once.
 *
 * Returns whether it withdrew the job, which is also what tells the caller
 * the browser can try again (#244).
 */
async function withdrawIfApprovedAgain(
  sql: Sql,
  client: LastFmClient,
  handoff: HandoffRow,
  token: string,
  nowSec: number,
  provenAccount?: string | null,
): Promise<boolean> {
  if (handoff.state !== 'pending_upload' || !handoff.job_id || !handoff.username) {
    return false;
  }
  // Cheap first, so a duplicate during an upload doesn't call Last.fm.
  const uploading = await sql.first<{ n: number }>(
    'SELECT 1 AS n FROM chunks WHERE job_id = ? LIMIT 1', [handoff.job_id],
  );
  if (uploading) {
    return false;
  }
  const account = provenAccount !== undefined
    ? provenAccount
    : await exchangeOtherToken(sql, client, handoff.id, token);
  if (!account || account !== normalizeUsername(handoff.username)) {
    return false;
  }
  return failHandoff(sql, handoff.id, 'duplicate_approval', nowSec, 'pending_upload', { beforeUpload: true });
}

/**
 * The (normalised) account Last.fm exchanges a token other than the winner's
 * for, or null: refused by Last.fm, for any reason, or past
 * `MAX_OTHER_TOKEN_EXCHANGES` for this handoff. The session key is dropped
 * here; it is only ever proof of who approved.
 */
async function exchangeOtherToken(
  sql: Sql,
  client: LastFmClient,
  handoffId: string,
  token: string,
): Promise<string | null> {
  // Counted before asking, so concurrent replays can't overrun the bound.
  const counted = await sql.run(
    `UPDATE handoffs SET exchange_attempts = exchange_attempts + 1
      WHERE id = ? AND state IN ('exchanging', 'pending_upload') AND exchange_attempts < ?`,
    [handoffId, 1 + MAX_OTHER_TOKEN_EXCHANGES],
  );
  if (counted.changes === 0) {
    return null;
  }
  try {
    return normalizeUsername((await client.getSession(token)).username) || null;
  } catch {
    return null;
  }
}

/**
 * Terminates a handoff and releases its slot.
 *
 * Guarded against clobbering a terminal row: a reaper firing while a finalize
 * is committing must not turn a live job's handoff back into a failure. Any job
 * row already created is cancelled and its credential nulled in the same batch,
 * because a failed handoff must never leave a usable key behind; only if the
 * handoff did fail, so a finalize that won the race keeps its job.
 *
 * `onlyFrom` restricts it to a handoff in that state (a compare-and-set), for
 * callers acting on a state they read earlier. `beforeUpload` restricts it to
 * one whose job has no chunk yet, checked in the same statement, so an upload
 * landing meanwhile keeps it. `ownedBy` restricts it to a handoff for that
 * (normalised) account or one that hasn't adopted any yet. Returns whether it
 * failed it.
 */
export async function failHandoff(
  sql: Sql,
  handoffId: string,
  reason: string,
  nowSec: number,
  onlyFrom?: HandoffState,
  opts: { beforeUpload?: boolean; ownedBy?: string } = {},
): Promise<boolean> {
  const handoff = await sql.first<HandoffRow>('SELECT * FROM handoffs WHERE id = ?', [handoffId]);
  if (!handoff || isTerminalHandoffState(handoff.state) || (onlyFrom && handoff.state !== onlyFrom)) {
    return false;
  }
  const beforeUpload = !!opts.beforeUpload && !!handoff.job_id;
  const owned = opts.ownedBy !== undefined;
  const statements: { query: string; params: unknown[] }[] = [
    {
      query: `UPDATE handoffs
                 SET state = 'failed', live_username = NULL, failure_reason = ?, updated_at = ?
               WHERE id = ? AND state NOT IN ('active', 'failed', 'reaped')
                 ${onlyFrom ? 'AND state = ?' : ''}
                 ${beforeUpload ? 'AND NOT EXISTS (SELECT 1 FROM chunks WHERE job_id = ?)' : ''}
                 ${owned ? "AND (username = '' OR username = ?)" : ''}`,
      params: [
        reason, nowSec, handoffId,
        ...(onlyFrom ? [onlyFrom] : []),
        ...(beforeUpload ? [handoff.job_id] : []),
        ...(owned ? [opts.ownedBy] : []),
      ],
    },
  ];
  // Creation may have linked a job since the read above; use the transaction's link.
  statements.push({
    query: `UPDATE jobs
               SET state = 'cancelled', live_username = NULL, state_reason = ?,
                   session_key_ct = NULL, session_key_iv = NULL, updated_at = ?
             WHERE state = 'pending'
               AND id = (SELECT job_id FROM handoffs WHERE id = ? AND state = 'failed')`,
    params: [reason, nowSec, handoffId],
  });
  const results = await sql.batch(statements);
  return results[0].changes > 0;
}

/**
 * Withdraws a handoff whose upload the browser gave up on: approved, so it has
 * a `pending` job holding the user's Last.fm key, but the chunks or the
 * finalize failed for good. Nothing ever sends from a `pending` job, yet it
 * holds the user's `live_username` (so `/job/live` and the status page call it
 * running) and a capacity slot until the reaper ends it, up to
 * `HANDOFF_TTL_SECONDS` later.
 *
 * Only from `pending_upload`. `finalizing` and later may be activating or
 * sending, and the browser that failed to finalize might just have lost the
 * response; those stay the reaper's and the job actions' to end. The job is
 * cancelled and its key nulled with the handoff (`failHandoff`), and with no
 * manifest `/import/:id` no longer counts it (#167).
 */
export async function withdrawUpload(sql: Sql, handoffId: string, nowSec: number): Promise<boolean> {
  return failHandoff(sql, handoffId, 'upload_failed', nowSec, 'pending_upload');
}

/**
 * Withdraws a handoff nobody approved: the browser that preflighted it came
 * back from Last.fm without authorising (Back, a closed tab, a denial).
 *
 * Until then it sat in `issued` for `HANDOFF_TTL_SECONDS`, holding the user's
 * `live_username` (so `/job/live` said they had something running, #164) and a
 * capacity slot, and approving that Last.fm page later still made a job for a
 * queue the browser had taken back (#165).
 *
 * A compare-and-set from `issued` only. Anything later has been approved and
 * may hold a credential or a job, which is `failHandoff`'s and the reaper's to
 * end. An `issued` row never has a job: the job is created in the same batch
 * that moves `exchanging` to `pending_upload`. Moving to `failed` clears
 * `live_username`, which frees the slot and the per-user lock, and
 * `handleCallback` refuses a failed handoff.
 *
 * Returns whether it was withdrawn; false for an unknown id or any state but
 * `issued`.
 */
export async function abandonHandoff(sql: Sql, handoffId: string, nowSec: number): Promise<boolean> {
  return transitionHandoff(sql, handoffId, 'issued', 'failed', nowSec, 'failure_reason = ?', ['abandoned']);
}

export type FinalizeResult =
  | { ok: true; jobId: string; alreadyActive: boolean }
  | { ok: false; reason: 'unknown' | 'bad_state' | 'incomplete_upload' | 'digest_mismatch' };

/**
 * Step 4: publish the manifest and activate.
 *
 * The `active` transition is conditional on every chunk being present,
 * hash-verified, contiguous and non-overlapping — checked from the chunk rows
 * alone, so a missing, duplicated or reordered chunk is detectable without
 * reading the blobs.
 *
 * The client clears its own state only after this returns success. If the
 * response is lost, the client must ask the server rather than assume failure:
 * resuming locally while a live job exists is the single most likely source of
 * duplicates in the design.
 */
export async function finalize(
  sql: Sql,
  handoffId: string,
  manifestKey: string,
  manifestDigest: string,
  nowSec: number,
): Promise<FinalizeResult> {
  const handoff = await sql.first<HandoffRow>('SELECT * FROM handoffs WHERE id = ?', [handoffId]);
  if (!handoff || !handoff.job_id) {
    return { ok: false, reason: 'unknown' };
  }
  if (handoff.state === 'active') {
    return { ok: true, jobId: handoff.job_id, alreadyActive: true };
  }
  if (handoff.state !== 'pending_upload') {
    return { ok: false, reason: 'bad_state' };
  }

  const chunks = await sql.all<{
    chunk_index: number;
    start_index: number;
    end_index: number;
    verified: number;
  }>(
    'SELECT chunk_index, start_index, end_index, verified FROM chunks WHERE job_id = ? ORDER BY chunk_index ASC',
    [handoff.job_id],
  );

  if (chunks.length !== handoff.chunk_count) {
    return { ok: false, reason: 'incomplete_upload' };
  }

  let expectedStart = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (chunk.chunk_index !== i || !chunk.verified) {
      return { ok: false, reason: 'incomplete_upload' };
    }
    // Contiguity is what makes gaps and overlaps impossible: a chunk that does
    // not begin exactly where the previous ended means tracks are missing or
    // duplicated, and neither is detectable later.
    if (chunk.start_index !== expectedStart || chunk.end_index <= chunk.start_index) {
      return { ok: false, reason: 'incomplete_upload' };
    }
    expectedStart = chunk.end_index;
  }
  if (expectedStart !== handoff.track_count) {
    return { ok: false, reason: 'incomplete_upload' };
  }

  const moved = await transitionHandoff(sql, handoffId, 'pending_upload', 'finalizing', nowSec);
  if (!moved) {
    return { ok: false, reason: 'bad_state' };
  }

  await sql.batch([
    {
      query: `UPDATE jobs
                 SET state = 'active', manifest_key = ?, manifest_digest = ?,
                     next_eligible_at = ?, updated_at = ?
               WHERE id = ? AND state = 'pending'`,
      params: [manifestKey, manifestDigest, nowSec, nowSec, handoff.job_id],
    },
    {
      query: `UPDATE handoffs
                 SET state = 'active', live_username = NULL, updated_at = ?
               WHERE id = ? AND state = 'finalizing'`,
      params: [nowSec, handoffId],
    },
  ]);

  return { ok: true, jobId: handoff.job_id, alreadyActive: false };
}

/** Queries `failHandoff` spends on one handoff: its read and the batch that fails it. */
export const HANDOFF_REAP_QUERIES = 2;

/**
 * Reaps abandoned handoffs.
 *
 * A user who closes the tab mid-flow must not leave a permanent write
 * credential behind. Reaping is a conditional update with a freshness check,
 * never an unconditional delete, so it cannot race an upload that is still
 * making progress.
 *
 * Oldest first, and at most `limit` of them (-1: all). The cron tick shares
 * one D1 query budget with the scheduler (`TICK_QUERY_BUDGET`), and each one
 * costs `HANDOFF_REAP_QUERIES`, so a burst of expiries used to push the
 * invocation past its 50 queries before any job ran (#211). Any left over are
 * reaped by a later tick.
 */
export async function reapExpiredHandoffs(sql: Sql, nowSec: number, limit = -1): Promise<number> {
  const stale = await sql.all<HandoffRow>(
    `SELECT * FROM handoffs
      WHERE state IN ('issued','exchanging','pending_upload','finalizing')
        AND expires_at <= ?
      ORDER BY expires_at ASC
      LIMIT ?`,
    [nowSec, limit],
  );
  for (const handoff of stale) {
    // eslint-disable-next-line no-await-in-loop
    await failHandoff(sql, handoff.id, 'reaped', nowSec);
  }
  return stale.length;
}
