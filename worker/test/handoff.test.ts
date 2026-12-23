/**
 * Handoff tests, including the failure modes that matter more than the happy
 * path: replayed callbacks, a username that does not match, an expired state,
 * a forged state, and an upload with a gap in it.
 */
import { DatabaseSync } from 'node:sqlite';
import { schemaSql } from './schema';
import { Sql, SqlResult } from '../src/store';
import {
  preflight,
  handleCallback,
  finalize,
  failHandoff,
  abandonHandoff,
  reapExpiredHandoffs,
  MAX_TRACKS_PER_JOB,
} from '../src/handoff';
import {
  signHandoffState,
  verifyHandoffState,
  encryptCredential,
  decryptCredential,
  sha256Hex,
  normalizeUsername,
} from '../src/crypto';

const SIGNING_KEY = 'test-signing-key';
const CRED_KEY = 'test-credential-key';
const CALLBACK = 'https://api.savas.ca/scrobblify/auth/callback';
const NOW = 1_800_000_000;

class NodeSql implements Sql {
  constructor(private db: DatabaseSync) {}

  async all<T>(query: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(query).all(...(params as any[])) as T[];
  }

  async first<T>(query: string, params: unknown[] = []): Promise<T | null> {
    return (this.db.prepare(query).get(...(params as any[])) ?? null) as T | null;
  }

  async run(query: string, params: unknown[] = []): Promise<SqlResult> {
    return { changes: Number(this.db.prepare(query).run(...(params as any[])).changes) };
  }

  async batch(statements: { query: string; params?: unknown[] }[]): Promise<SqlResult[]> {
    const out: SqlResult[] = [];
    this.db.exec('BEGIN');
    try {
      for (const s of statements) {
        // eslint-disable-next-line no-await-in-loop
        out.push(await this.run(s.query, s.params ?? []));
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return out;
  }
}

/** Stands in for LastFmClient; counts calls so replay protection is provable. */
class FakeLastFm {
  public getSessionCalls = 0;

  /** Tokens it exchanged for a key; a junk token is refused, as Last.fm does. */
  public exchanged = 0;

  private spent = new Set<string>();

  constructor(
    private username: string,
    private behaviour: 'ok' | 'throw' = 'ok',
  ) {}

  async getSession(token: string) {
    this.getSessionCalls += 1;
    if (this.behaviour === 'throw' || token.includes('junk') || this.spent.has(token)) {
      throw new Error('Last.fm API error 4 (HTTP 200): Invalid token');
    }
    this.spent.add(token);
    this.exchanged += 1;
    return { sessionKey: `sk-for-${this.username}-${token}`, username: this.username };
  }
}

/**
 * A Last.fm that knows which account approved which token, as the real one
 * does: any other token fails to exchange. `hold` keeps a token's exchange
 * waiting until the test releases it, to run two callbacks at once.
 */
class AccountsLastFm {
  public calls: string[] = [];

  private held = new Map<string, () => void>();

  private released = new Set<string>();

  private exchanged = new Set<string>();

  constructor(private accounts: Record<string, string>, private hold: string[] = []) {}

  async getSession(token: string) {
    this.calls.push(token);
    if (this.hold.includes(token) && !this.released.has(token)) {
      await new Promise<void>((resolve) => { this.held.set(token, resolve); });
    }
    const username = this.accounts[token];
    // Tokens are single-use: a second exchange fails, as on Last.fm.
    if (!username || this.exchanged.has(token)) {
      throw new Error('Last.fm API error 4 (HTTP 200): Invalid authentication token supplied');
    }
    this.exchanged.add(token);
    return { sessionKey: `sk-for-${username}-${token}`, username };
  }

  /** Waits for a held exchange of `token` to start; false if it never does. */
  async waitHeld(token: string, ms = 2000) {
    const deadline = Date.now() + ms;
    while (!this.held.has(token) && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await tick(5);
    }
    return this.held.has(token);
  }

  /** Lets `token` through, now and from then on. */
  release(token: string) {
    this.released.add(token);
    const resolve = this.held.get(token);
    this.held.delete(token);
    if (resolve) {
      resolve();
    }
  }
}

/**
 * A handoff row without `exchange_attempts`, which counts every token asked
 * about (`MAX_OTHER_TOKEN_EXCHANGES`), so "changes nothing" can be checked.
 */
function withoutCounter(row: any) {
  if (!row) {
    return row;
  }
  const { exchange_attempts: ignored, ...rest } = row;
  return rest;
}

const tick = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

function freshDb(): Sql {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql());
  return new NodeSql(db);
}

const req = (username: string, trackCount = 10_000) => ({
  username,
  payloadDigest: 'abc123',
  trackCount,
  chunkCount: 2,
  declaredBytes: 5000,
  importId: 'import-id-0123456789abcdef',
});

async function addChunks(
  sql: Sql,
  jobId: string,
  ranges: [number, number][],
  opts: { verified?: boolean } = {},
) {
  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i];
    // eslint-disable-next-line no-await-in-loop
    await sql.run(
      `INSERT INTO chunks (job_id, chunk_index, r2_key, start_index, end_index,
                           entry_count, digest, compressed_bytes, uncompressed_bytes,
                           verified, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'd', 10, 20, ?, ?)`,
      [jobId, i, `${jobId}/${i}`, start, end, end - start, opts.verified === false ? 0 : 1, NOW],
    );
  }
}

async function main() {
  console.log('\n-- state signing --');
  const state = await signHandoffState({ h: 'abc', exp: NOW + 600 }, SIGNING_KEY);
  check('round-trips', (await verifyHandoffState(state, SIGNING_KEY, NOW))?.h === 'abc');
  check('rejects a wrong key', (await verifyHandoffState(state, 'other', NOW)) === null);
  check('rejects when expired', (await verifyHandoffState(state, SIGNING_KEY, NOW + 601)) === null);
  check('rejects a tampered body',
    (await verifyHandoffState(`x${state}`, SIGNING_KEY, NOW)) === null);
  check('rejects a truncated value', (await verifyHandoffState('nodot', SIGNING_KEY, NOW)) === null);
  check('rejects an empty signature',
    (await verifyHandoffState('body.', SIGNING_KEY, NOW)) === null);

  // A client-generated state must not be accepted: that is the entire point of
  // the server preflight.
  const forged = `${Buffer.from(JSON.stringify({ h: 'abc', exp: NOW + 600 })).toString('base64url')}.AAAA`;
  check('rejects an unsigned forgery', (await verifyHandoffState(forged, SIGNING_KEY, NOW)) === null);

  console.log('\n-- credential encryption --');
  const encrypted = await encryptCredential('session-key-value', CRED_KEY, 'job-1');
  check('ciphertext is not the plaintext', !encrypted.ciphertext.includes('session-key-value'));
  check('decrypts with the right job', await decryptCredential(encrypted, CRED_KEY, 'job-1') === 'session-key-value');
  check('a credential moved to another job will not decrypt',
    (await decryptCredential(encrypted, CRED_KEY, 'job-2')) === null);
  check('wrong secret fails closed',
    (await decryptCredential(encrypted, 'wrong', 'job-1')) === null);
  const again = await encryptCredential('session-key-value', CRED_KEY, 'job-1');
  check('iv is random per encryption', again.ciphertext !== encrypted.ciphertext);

  console.log('\n-- preflight --');
  const sql = freshDb();
  const pre = await preflight(sql, req('Alice'), SIGNING_KEY, CALLBACK, NOW);
  check('succeeds', pre.ok);
  check('callback carries an encoded state',
    (pre as any).callbackUrl.startsWith(`${CALLBACK}?state=`));
  check('state is url-encoded so Last.fm cannot swallow it',
    !(pre as any).callbackUrl.slice(CALLBACK.length + 7).includes('&'));

  const stored = await sql.first<any>('SELECT * FROM handoffs WHERE id = ?', [(pre as any).handoffId]);
  check('username is normalised at rest', stored.username === 'alice', stored.username);
  check('starts in issued', stored.state === 'issued');

  const dup = await preflight(sql, req('alice'), SIGNING_KEY, CALLBACK, NOW);
  check('a second tab is refused', !dup.ok && (dup as any).reason === 'already_live', dup);

  const huge = await preflight(sql, req('bob', MAX_TRACKS_PER_JOB + 1), SIGNING_KEY, CALLBACK, NOW);
  check('admission control rejects unfinishable jobs',
    !huge.ok && (huge as any).reason === 'too_large', huge);
  const empty = await preflight(sql, req('bob', 0), SIGNING_KEY, CALLBACK, NOW);
  check('rejects an empty job', !empty.ok);

  const paused = freshDb();
  await paused.run('UPDATE control SET paused = 1 WHERE id = 1');
  const whilePaused = await preflight(paused, req('carol'), SIGNING_KEY, CALLBACK, NOW);
  check('kill switch blocks new handoffs',
    !whilePaused.ok && (whilePaused as any).reason === 'paused');

  console.log('\n-- callback: the username check --');
  const db2 = freshDb();
  const p2 = await preflight(db2, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
  const attacker = new FakeLastFm('mallory');
  const mismatch = await handleCallback(
    db2, attacker as any, { state: p2.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
  );
  check('a different account is refused',
    !mismatch.ok && (mismatch as any).reason === 'username_mismatch', mismatch);
  let hrow = await db2.first<any>('SELECT * FROM handoffs WHERE id = ?', [p2.handoffId]);
  check('handoff failed', hrow.state === 'failed' && hrow.failure_reason === 'username_mismatch');
  check('no job was created', hrow.job_id === null);
  check('slot released', hrow.live_username === null);
  const anyJob = await db2.all('SELECT id FROM jobs');
  check('mismatched credential is never persisted', anyJob.length === 0, anyJob);

  console.log('\n-- callback: happy path --');
  const db3 = freshDb();
  const p3 = await preflight(db3, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
  const lastfm = new FakeLastFm('Alice');
  const cb = await handleCallback(
    db3, lastfm as any, { state: p3.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
  );
  check('exchange succeeds', cb.ok);
  check('the result names the Last.fm user', (cb as any).username === 'Alice', cb);
  check('case difference in username is tolerated', cb.ok);
  const job = await db3.first<any>('SELECT * FROM jobs WHERE id = ?', [(cb as any).jobId]);
  check('job created in pending, not active', job.state === 'pending');
  check('credential stored encrypted', job.session_key_ct && !job.session_key_ct.includes('sk-for'));
  check('credential decrypts under the job id',
    (await decryptCredential(
      { ciphertext: job.session_key_ct, iv: job.session_key_iv }, CRED_KEY, job.id,
    )) === 'sk-for-Alice-tok');
  check('credential TTL recorded', job.credential_expires_at > NOW);
  check('algorithm version pinned', job.algorithm_version === 1);
  /*
    Copied onto the job rather than read back through the handoff. The handoff
    row is reaped, but "was this queue handed over, and how far did it get" has
    to stay answerable for as long as the job's own record survives — that is
    the entire point of the identity.
  */
  check('the import id follows the queue onto the job',
    job.import_id === 'import-id-0123456789abcdef', job.import_id);

  console.log('\n-- callback: replay --');
  const replay = await handleCallback(
    db3, lastfm as any, { state: p3.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
  );
  check('replay returns the winner outcome', replay.ok && (replay as any).alreadyDone === true, replay);
  check('replay does not call auth.getSession again', lastfm.getSessionCalls === 1, lastfm.getSessionCalls);
  check('replay returns the same job', (replay as any).jobId === (cb as any).jobId);
  const jobCount = await db3.all('SELECT id FROM jobs');
  check('replay did not create a second job', jobCount.length === 1, jobCount.length);

  /*
    The state is in the authorise URL, so whoever preflighted holds it. Once
    the victim has approved, a replay with any token used to be answered with
    the victim's job, and the API turned that into a session for their account.
  */
  console.log('\n-- callback: a replay with a different token --');
  const handoffBefore = await db3.first<any>('SELECT * FROM handoffs WHERE id = ?', [p3.handoffId]);
  const jobBefore = await db3.first<any>('SELECT * FROM jobs WHERE id = ?', [(cb as any).jobId]);
  const stolen = await handleCallback(
    db3, lastfm as any, { state: p3.state, token: 'attacker-junk' }, SIGNING_KEY, CRED_KEY, NOW + 5,
  );
  check('is refused as a replay', !stolen.ok && (stolen as any).reason === 'replay', stolen);
  check('and its token gets no key', lastfm.exchanged === 1, lastfm.exchanged);
  check('and changes nothing on the handoff',
    JSON.stringify(withoutCounter(await db3.first<any>('SELECT * FROM handoffs WHERE id = ?', [p3.handoffId])))
      === JSON.stringify(withoutCounter(handoffBefore)));
  check('or on the job',
    JSON.stringify(await db3.first<any>('SELECT * FROM jobs WHERE id = ?', [(cb as any).jobId]))
      === JSON.stringify(jobBefore));
  const sameAgain = await handleCallback(
    db3, lastfm as any, { state: p3.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW + 5,
  );
  check('the real token still gets the winner outcome afterwards',
    sameAgain.ok && sameAgain.alreadyDone && sameAgain.jobId === (cb as any).jobId, sameAgain);
  check('the token is stored hashed, not in the clear',
    handoffBefore.exchange_token_hash === await sha256Hex(new TextEncoder().encode('tok'))
      && !JSON.stringify(handoffBefore).includes('"tok"'), handoffBefore.exchange_token_hash);

  /*
    #244: Last.fm answers one handoff twice, and the browser lands on the
    losing redirect. That answer must not be a dead end. When the token proves
    the same account and the job is still unuploaded, the pending job is
    withdrawn and the answer is `retry`; the session is refused exactly as
    for a replay, and every other replay keeps its meaning.
  */
  console.log('\n-- callback: a second approval of the same account answers retry (#244) --');
  {
    const db4 = freshDb();
    const p4 = await preflight(db4, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
    const same = new FakeLastFm('Alice');
    // eslint-disable-next-line no-await-in-loop
    const first = await handleCallback(
      db4, same as any, { state: p4.state, token: 'tok-a' }, SIGNING_KEY, CRED_KEY, NOW,
    );
    check('the first approval makes the job', first.ok && (first as any).jobId, first);
    // eslint-disable-next-line no-await-in-loop
    const second = await handleCallback(
      db4, same as any, { state: p4.state, token: 'tok-b' }, SIGNING_KEY, CRED_KEY, NOW + 7,
    );
    check('the second answers retry, not replay',
      !second.ok && (second as any).reason === 'retry', second);
    check('and its token gets no key', (second as any).jobId === undefined, second);
    const row = await db4.first<any>('SELECT * FROM handoffs WHERE id = ?', [p4.handoffId]);
    check('the handoff is failed as a duplicate approval',
      row.state === 'failed' && row.failure_reason === 'duplicate_approval', row);
    const job = await db4.first<any>('SELECT * FROM jobs WHERE id = ?', [(first as any).jobId]);
    check('the stranded job is cancelled, not left holding the account',
      job.state === 'cancelled' && job.session_key_ct === null, job);
    // eslint-disable-next-line no-await-in-loop
    const junk = await handleCallback(
      db4, same as any, { state: p4.state, token: 'attacker-junk' }, SIGNING_KEY, CRED_KEY, NOW + 7,
    );
    check('a junk token afterwards is still a replay',
      !junk.ok && (junk as any).reason === 'replay', junk);

    console.log('\n-- callback: an upload already running keeps the replay refusal (#244) --');
    const db5 = freshDb();
    const p5 = await preflight(db5, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
    const uploader = new FakeLastFm('Alice');
    // eslint-disable-next-line no-await-in-loop
    const one = await handleCallback(
      db5, uploader as any, { state: p5.state, token: 'tok-a' }, SIGNING_KEY, CRED_KEY, NOW,
    );
    await db5.run(
      `INSERT INTO chunks (job_id, chunk_index, r2_key, start_index, end_index,
                           entry_count, digest, compressed_bytes, uncompressed_bytes, created_at)
       VALUES (?, 0, ?, 0, 1, 1, ?, 1, 1, ?)`,
      [(one as any).jobId, 'test-chunk', 'd', NOW],
    );
    // eslint-disable-next-line no-await-in-loop
    const late = await handleCallback(
      db5, uploader as any, { state: p5.state, token: 'tok-b' }, SIGNING_KEY, CRED_KEY, NOW + 7,
    );
    check('a duplicate during an upload answers replay, not retry',
      !late.ok && (late as any).reason === 'replay', late);
    const stillRow = await db5.first<any>('SELECT * FROM handoffs WHERE id = ?', [p5.handoffId]);
    check('the handoff is left for the upload it is making',
      stillRow.state === 'pending_upload', stillRow);
  }

  /*
    Rows claimed before the hash column existed have nothing to compare a
    token against. They fail closed: their user signs in again instead.
  */
  console.log('\n-- callback: a replay of a row with no stored hash --');
  await db3.run('UPDATE handoffs SET exchange_token_hash = NULL WHERE id = ?', [p3.handoffId]);
  const legacy = await handleCallback(
    db3, lastfm as any, { state: p3.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW + 5,
  );
  check('fails closed even with the right token',
    !legacy.ok && (legacy as any).reason === 'replay', legacy);

  /*
    The other replay path: a duplicate that read the row while it was still
    `issued` and lost the claim to the winner.
  */
  console.log('\n-- callback: a replay that loses the claim --');
  for (const [label, token, expectOk] of [
    ['with the same token', 'tok', true],
    ['with a different token', 'attacker-junk', false],
  ] as const) {
    const raceDb = freshDb();
    const pc = await preflight(raceDb, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
    const racingLastFm = new FakeLastFm('alice');
    const origRun = raceDb.run.bind(raceDb);
    let winner: any = null;
    raceDb.run = async (query: string, params: unknown[] = []) => {
      if (!winner && query.includes('SET state = ?, updated_at = ?') && params[0] === 'exchanging') {
        raceDb.run = origRun;
        winner = await handleCallback(
          raceDb, racingLastFm as any, { state: pc.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
        );
      }
      return origRun(query, params);
    };
    // eslint-disable-next-line no-await-in-loop
    const loser = await handleCallback(
      raceDb, racingLastFm as any, { state: pc.state, token }, SIGNING_KEY, CRED_KEY, NOW,
    );
    check(`the winner exchanged (${label})`, winner?.ok && !winner.alreadyDone, winner);
    check(`the loser ${label} ${expectOk ? 'gets the winner outcome' : 'is refused as a replay'}`,
      expectOk
        ? loser.ok && loser.alreadyDone && loser.jobId === winner.jobId
        : !loser.ok && (loser as any).reason === 'replay',
      loser);
    check(`only the winner exchanged (${label})`, racingLastFm.exchanged === 1);
  }

  /*
    Last.fm can redirect a single handoff twice with different tokens: the
    approval given twice, two authorise pages approved. The first callback
    makes the job; the second is the one the browser waits on, and its token
    isn't the winner's, so it gets no session (#157). Nobody can upload to
    that job, yet it holds the account until reaped, an hour later (#182). A
    token Last.fm says belongs to the same account proves its caller is the
    one who approved, so that callback withdraws the job, provided its upload
    hasn't begun. Any other token changes nothing.
  */
  console.log('\n-- callback: a second approval with another token (#182) --');
  const liveFor = async (db: Sql, name: string) => db.first<any>(
    `SELECT 1 AS n FROM jobs WHERE live_username = ?
      UNION ALL SELECT 1 AS n FROM handoffs WHERE live_username = ? LIMIT 1`,
    [name, name],
  );
  const approvedOnce = async (username: string, accounts: Record<string, string>, hold: string[] = []) => {
    const db = freshDb();
    const p = await preflight(db, req(username, 100), SIGNING_KEY, CALLBACK, NOW) as any;
    const lastfm = new AccountsLastFm(accounts, hold);
    const callback = (token: string, at = NOW, exchangeSettleMs?: number) => handleCallback(
      db, lastfm as any, { state: p.state, token }, SIGNING_KEY, CRED_KEY, at,
      exchangeSettleMs === undefined ? undefined : { exchangeSettleMs },
    );
    const rows = async () => {
      const handoff = await db.first<any>('SELECT * FROM handoffs WHERE id = ?', [p.handoffId]);
      const job = handoff.job_id
        ? await db.first<any>('SELECT * FROM jobs WHERE id = ?', [handoff.job_id])
        : null;
      return { handoff: withoutCounter(handoff), job };
    };
    return {
      db, p, lastfm, callback, rows,
    };
  };

  for (const [label, username] of [['named', 'alice'], ['anonymous', '']] as const) {
    const h = await approvedOnce(username, { 'tok-a': 'Alice', 'tok-b': 'alice' });
    const first = await h.callback('tok-a') as any;
    check(`the first approval makes the job (${label})`, first.ok && !first.alreadyDone, first);
    const second = await h.callback('tok-b', NOW + 8);
    check(`the second answers retry, not a dead end (${label})`,
      !second.ok && (second as any).reason === 'retry', second);
    const { handoff, job } = await h.rows();
    check(`the handoff is withdrawn (${label})`,
      handoff.state === 'failed' && handoff.failure_reason === 'duplicate_approval'
      && handoff.live_username === null, handoff);
    check(`its job is cancelled (${label})`,
      job.state === 'cancelled' && job.live_username === null && job.manifest_key === null, job);
    check(`and its Last.fm key destroyed (${label})`,
      job.session_key_ct === null && job.session_key_iv === null);
    check(`the account is no longer live (${label})`, await liveFor(h.db, 'alice') === null);
    const again = await preflight(h.db, req('alice', 100), SIGNING_KEY, CALLBACK, NOW + 10);
    check(`and can hand over again at once (${label})`, again.ok, again);
  }

  for (const [label, token, accounts] of [
    ['another account\'s token', 'tok-m', { 'tok-a': 'alice', 'tok-m': 'mallory' }],
    ['a token Last.fm will not exchange', 'junk', { 'tok-a': 'alice' }],
  ] as const) {
    const h = await approvedOnce('alice', accounts);
    await h.callback('tok-a');
    const before = JSON.stringify(await h.rows());
    const second = await h.callback(token, NOW + 8);
    check(`${label} is refused as a replay`, !second.ok && (second as any).reason === 'replay', second);
    check(`${label} changes nothing`, JSON.stringify(await h.rows()) === before);
  }

  {
    /*
      Anyone holding the state can replay it with any token, and each other
      token now costs an auth.getSession, so a handoff asks Last.fm about a
      bounded number of them.
    */
    const h = await approvedOnce('alice', { 'tok-a': 'alice', 'tok-b': 'alice' });
    await h.callback('tok-a');
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const junk = await h.callback(`junk-${i}`, NOW + 8);
      check(`junk replay ${i + 1} is refused as a replay`, !junk.ok && (junk as any).reason === 'replay', junk);
    }
    check('only three other tokens are taken to Last.fm', h.lastfm.calls.length === 4, h.lastfm.calls);
    const second = await h.callback('tok-b', NOW + 9);
    check('a second approval past the bound is still a replay',
      !second.ok && (second as any).reason === 'replay', second);
    const { handoff, job } = await h.rows();
    check('and, unasked, withdraws nothing (Home\'s stalled-upload line is the fallback)',
      handoff.state === 'pending_upload' && job.state === 'pending', { handoff: handoff.state, job: job.state });
    check('without calling Last.fm', h.lastfm.calls.length === 4, h.lastfm.calls);
  }

  {
    // An upload has begun, so whoever got the session is using it.
    const h = await approvedOnce('alice', { 'tok-a': 'alice', 'tok-b': 'alice' });
    const first = await h.callback('tok-a') as any;
    await addChunks(h.db, first.jobId, [[0, 50]]);
    const before = JSON.stringify(await h.rows());
    const second = await h.callback('tok-b', NOW + 8);
    check('once the upload has begun, a second approval is a replay',
      !second.ok && (second as any).reason === 'replay', second);
    check('and leaves the upload alone', JSON.stringify(await h.rows()) === before);
    await h.db.run(
      `INSERT INTO chunks (job_id, chunk_index, r2_key, start_index, end_index, entry_count,
                           digest, compressed_bytes, uncompressed_bytes, verified, created_at)
       VALUES (?, 1, 'k1', 50, 100, 50, 'd', 10, 20, 1, ?)`,
      [first.jobId, NOW],
    );
    const fin = await finalize(h.db, h.p.handoffId, 'manifest', 'digest', NOW + 9);
    check('which still finalizes', fin.ok && !(fin as any).alreadyActive, fin);
  }

  {
    const h = await approvedOnce('alice', { 'tok-a': 'alice', 'tok-b': 'alice' });
    const first = await h.callback('tok-a') as any;
    await addChunks(h.db, first.jobId, [[0, 50], [50, 100]]);
    await finalize(h.db, h.p.handoffId, 'manifest', 'digest', NOW + 5);
    const second = await h.callback('tok-b', NOW + 8);
    const { handoff, job } = await h.rows();
    check('after finalize, a second approval is a replay',
      !second.ok && (second as any).reason === 'replay', second);
    check('and the running job keeps its key',
      handoff.state === 'active' && job.state === 'active' && job.session_key_ct !== null
      && job.live_username === 'alice', { handoff: handoff.state, job: job.state });
  }

  /*
    The races: the second approval reads a chunkless `pending_upload` handoff,
    then waits on Last.fm. Whatever lands meanwhile wins.
  */
  for (const [label, land] of [
    ['a chunk', async (db: Sql, jobId: string) => { await addChunks(db, jobId, [[0, 50]]); }],
    ['a finalize', async (db: Sql, jobId: string, handoffId: string) => {
      await addChunks(db, jobId, [[0, 50], [50, 100]]);
      const fin = await finalize(db, handoffId, 'manifest', 'digest', NOW + 5);
      check('(the racing finalize succeeds)', fin.ok, fin);
    }],
  ] as const) {
    const h = await approvedOnce('alice', { 'tok-a': 'alice', 'tok-b': 'alice' }, ['tok-b']);
    const first = await h.callback('tok-a') as any;
    const second = h.callback('tok-b', NOW + 8);
    check(`${label} landing mid-check: the second approval asks Last.fm`, await h.lastfm.waitHeld('tok-b'));
    await land(h.db, first.jobId, h.p.handoffId);
    const before = JSON.stringify(await h.rows());
    h.lastfm.release('tok-b');
    const answer = await second;
    check(`${label} landing mid-check: the second approval is a replay`,
      !answer.ok && (answer as any).reason === 'replay', answer);
    check(`${label} landing mid-check: nothing is withdrawn`, JSON.stringify(await h.rows()) === before);
  }

  /*
    Two callbacks at once: the second reads the handoff while the first is
    still exchanging. It used to answer `bad_state` at once, stranding the job
    the first then made just the same. It now waits for the exchange to settle.
  */
  {
    const h = await approvedOnce('alice', { 'tok-a': 'alice', 'tok-b': 'alice' }, ['tok-a']);
    const first = h.callback('tok-a');
    await h.lastfm.waitHeld('tok-a');
    const second = h.callback('tok-b', NOW + 1);
    await tick(50);
    h.lastfm.release('tok-a');
    const [a, b] = await Promise.all([first, second]);
    check('concurrent approvals: the first makes the job', a.ok && !(a as any).alreadyDone, a);
    check('concurrent approvals: the second answers retry',
      !b.ok && (b as any).reason === 'retry', b);
    const { handoff, job } = await h.rows();
    check('concurrent approvals: the job nobody can upload to is withdrawn',
      handoff.state === 'failed' && job.state === 'cancelled' && job.session_key_ct === null,
      { handoff: handoff.state, job: job.state });
  }
  {
    const h = await approvedOnce('alice', { 'tok-a': 'alice' }, ['tok-a']);
    const first = h.callback('tok-a');
    await h.lastfm.waitHeld('tok-a');
    const duplicate = h.callback('tok-a', NOW + 1);
    await tick(50);
    h.lastfm.release('tok-a');
    const [a, b] = await Promise.all([first, duplicate]);
    check('a concurrent duplicate of the same callback gets the winner outcome',
      b.ok && (b as any).alreadyDone && (b as any).jobId === (a as any).jobId, b);
    check('without exchanging the token twice',
      h.lastfm.calls.filter((t) => t === 'tok-a').length === 1, h.lastfm.calls);
  }

  /*
    The first exchange outlasts the second callback's wait (Last.fm slow, or
    the first invocation hung or gone). The second used to answer `bad_state`
    and leave the handoff `exchanging`, and the first then made the job all
    the same: stranded exactly as before (#182). A second approval that can
    prove itself now ends the exchange, and the first then stores nothing.
  */
  console.log('\n-- callback: a first exchange that outlasts the wait --');
  const SHORT_SETTLE = 100;
  const anyJobs = async (db: Sql) => db.all<any>('SELECT id, state, live_username, session_key_ct FROM jobs');
  for (const [label, username] of [['named', 'alice'], ['anonymous', '']] as const) {
    const h = await approvedOnce(username, { 'tok-a': 'alice', 'tok-b': 'Alice' }, ['tok-a']);
    const first = h.callback('tok-a');
    await h.lastfm.waitHeld('tok-a');
    const second = await h.callback('tok-b', NOW + 8, SHORT_SETTLE);
    check(`a second approval by the account answers replay (${label})`,
      !second.ok && (second as any).reason === 'replay', second);
    const { handoff } = await h.rows();
    check(`and ends the stalled exchange (${label})`,
      handoff.state === 'failed' && handoff.failure_reason === 'duplicate_approval'
      && handoff.live_username === null && handoff.job_id === null, handoff);
    check(`the account is not live meanwhile (${label})`, await liveFor(h.db, 'alice') === null);
    h.lastfm.release('tok-a');
    const a = await first;
    check(`the first exchange then makes no job (${label})`,
      !a.ok && (a as any).reason === 'superseded', a);
    check(`so no key is stored anywhere (${label})`, (await anyJobs(h.db)).length === 0, await anyJobs(h.db));
    check(`and the browser can hand over again (${label})`,
      (await preflight(h.db, req('alice', 100), SIGNING_KEY, CALLBACK, NOW + 10)).ok);
  }

  for (const [label, token, accounts] of [
    ['another account\'s token', 'tok-m', { 'tok-a': 'alice', 'tok-m': 'mallory' }],
    ['a token Last.fm will not exchange', 'junk', { 'tok-a': 'alice' }],
  ] as const) {
    const h = await approvedOnce('alice', accounts, ['tok-a']);
    const first = h.callback('tok-a');
    await h.lastfm.waitHeld('tok-a');
    const second = await h.callback(token, NOW + 8, SHORT_SETTLE);
    check(`${label} during a long exchange is refused`,
      !second.ok && (second as any).reason === 'bad_state', second);
    check(`${label} leaves the exchange alone`, (await h.rows()).handoff.state === 'exchanging');
    h.lastfm.release('tok-a');
    const a = await first as any;
    const { job } = await h.rows();
    check(`${label}: the first exchange still makes its job`,
      a.ok && job && job.state === 'pending' && job.session_key_ct !== null, a);
  }

  {
    // A duplicate of the stalled callback itself holds the same token.
    const h = await approvedOnce('alice', { 'tok-a': 'alice' }, ['tok-a']);
    const first = h.callback('tok-a');
    await h.lastfm.waitHeld('tok-a');
    const duplicate = await h.callback('tok-a', NOW + 8, SHORT_SETTLE);
    check('a duplicate of a stalled exchange gets no session',
      !duplicate.ok && (duplicate as any).reason === 'exchange_failed', duplicate);
    const { handoff } = await h.rows();
    check('and ends it', handoff.state === 'failed' && handoff.failure_reason === 'exchange_stalled'
      && handoff.live_username === null, handoff);
    check('without exchanging the token again', h.lastfm.calls.length === 1, h.lastfm.calls);
    h.lastfm.release('tok-a');
    const a = await first;
    check('the stalled exchange then stores nothing',
      !a.ok && (await anyJobs(h.db)).length === 0, { a, jobs: await anyJobs(h.db) });
  }

  {
    // The first exchange finishes while the second is asking Last.fm.
    const h = await approvedOnce('alice', { 'tok-a': 'alice', 'tok-b': 'alice' }, ['tok-a', 'tok-b']);
    const first = h.callback('tok-a');
    await h.lastfm.waitHeld('tok-a');
    const second = h.callback('tok-b', NOW + 8, SHORT_SETTLE);
    check('(the second asks Last.fm after the wait)', await h.lastfm.waitHeld('tok-b'));
    h.lastfm.release('tok-a');
    const a = await first as any;
    check('the first exchange makes its job', a.ok, a);
    h.lastfm.release('tok-b');
    const b = await second;
    check('the second, finding the job, answers retry', !b.ok && (b as any).reason === 'retry', b);
    const { handoff, job } = await h.rows();
    check('and withdraws the job nobody uploaded to',
      handoff.state === 'failed' && handoff.failure_reason === 'duplicate_approval'
      && job.state === 'cancelled' && job.session_key_ct === null, { handoff: handoff.state, job: job.state });
  }

  for (const [label, username] of [['named', 'alice'], ['anonymous', '']] as const) {
    // Not only a second approval: the reaper can end a handoff mid-exchange.
    const h = await approvedOnce(username, { 'tok-a': 'alice' }, ['tok-a']);
    const first = h.callback('tok-a', NOW + 3590);
    await h.lastfm.waitHeld('tok-a');
    check('(the reaper ends the exchanging handoff)', await reapExpiredHandoffs(h.db, NOW + 3600) === 1);
    h.lastfm.release('tok-a');
    const a = await first;
    const leftover = await anyJobs(h.db);
    check(`an exchange the reaper ended stores no job and no key (${label}, #191)`,
      !a.ok && a.reason === 'expired' && leftover.length === 0, { a, leftover });
    check(`and leaves the account free (${label}, #191)`, await liveFor(h.db, 'alice') === null);
  }

  {
    // The reaper read job_id = NULL, but creation wins before its failure batch.
    const h = await approvedOnce('alice', { 'tok-a': 'alice' }, ['tok-a']);
    const first = h.callback('tok-a', NOW + 3590);
    await h.lastfm.waitHeld('tok-a');
    const originalBatch = h.db.batch.bind(h.db);
    h.db.batch = async (statements) => {
      if (statements[0].query.includes("SET state = 'failed'")) {
        h.db.batch = originalBatch;
        h.lastfm.release('tok-a');
        const created = await first;
        check('creation wins after the reaper read the handoff (#191)', created.ok, created);
      }
      return originalBatch(statements);
    };
    check('the reaper then fails that handoff (#191)', await reapExpiredHandoffs(h.db, NOW + 3600) === 1);
    const jobs = await anyJobs(h.db);
    check('the reaper cancels the newly linked job and destroys its key (#191)',
      jobs.length === 1 && jobs[0].state === 'cancelled'
      && jobs[0].session_key_ct === null && jobs[0].live_username === null, jobs);
    check('the account is free when creation wins the race (#191)', await liveFor(h.db, 'alice') === null);
  }

  console.log('\n-- callback: rejections --');
  const db4 = freshDb();
  const p4 = await preflight(db4, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
  const bad = await handleCallback(
    db4, new FakeLastFm('alice') as any,
    { state: 'garbage', token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
  );
  check('forged state refused', !bad.ok && (bad as any).reason === 'bad_state');
  const noToken = await handleCallback(
    db4, new FakeLastFm('alice') as any,
    { state: p4.state, token: '' }, SIGNING_KEY, CRED_KEY, NOW,
  );
  check('missing token refused', !noToken.ok);

  const expiredCb = await handleCallback(
    db4, new FakeLastFm('alice') as any,
    { state: p4.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW + 7200,
  );
  check('expired state refused', !expiredCb.ok, expiredCb);

  const db5 = freshDb();
  const p5 = await preflight(db5, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
  const failing = new FakeLastFm('alice', 'throw');
  const failed = await handleCallback(
    db5, failing as any, { state: p5.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
  );
  check('a failed exchange is reported', !failed.ok && (failed as any).reason === 'exchange_failed');
  hrow = await db5.first<any>('SELECT * FROM handoffs WHERE id = ?', [p5.handoffId]);
  check('failed exchange releases the slot', hrow.live_username === null);
  check('failed exchange is not left mid-flight', hrow.state === 'failed');

  console.log('\n-- abandon: a handoff nobody approved --');
  {
    const db = freshDb();
    const p = await preflight(db, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
    check('an issued handoff is abandoned', await abandonHandoff(db, p.handoffId, NOW + 5) === true);
    const row = await db.first<any>('SELECT * FROM handoffs WHERE id = ?', [p.handoffId]);
    check('it is failed as abandoned',
      row.state === 'failed' && row.failure_reason === 'abandoned', row);
    check('and holds no account lock', row.live_username === null, row.live_username);
    check('a second abandon changes nothing', await abandonHandoff(db, p.handoffId, NOW + 6) === false);

    // Approving the same Last.fm page afterwards (#165).
    const lastfm = new FakeLastFm('alice');
    const late = await handleCallback(
      db, lastfm as any, { state: p.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW + 10,
    );
    check('a later approval is refused', !late.ok && (late as any).reason === 'abandoned', late);
    check('without exchanging the token', lastfm.getSessionCalls === 0, lastfm.getSessionCalls);
    check('and creates no job, so no credential', (await db.all('SELECT id FROM jobs')).length === 0);

    const again = await preflight(db, req('alice'), SIGNING_KEY, CALLBACK, NOW + 20);
    check('the user can hand over again at once', again.ok, again);

    // Once approved, only the reaper or a failure may end it.
    const db2 = freshDb();
    const p2 = await preflight(db2, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
    const cb2 = await handleCallback(
      db2, new FakeLastFm('alice') as any, { state: p2.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
    ) as any;
    check('a handoff with a job is not abandoned', await abandonHandoff(db2, p2.handoffId, NOW) === false);
    const kept = await db2.first<any>('SELECT * FROM handoffs WHERE id = ?', [p2.handoffId]);
    const keptJob = await db2.first<any>('SELECT * FROM jobs WHERE id = ?', [cb2.jobId]);
    check('it is left as it was',
      kept.state === 'pending_upload' && kept.live_username === 'alice' && kept.failure_reason === null, kept);
    check('and so is its job',
      keptJob.state === 'pending' && keptJob.session_key_ct !== null, keptJob.state);

    check('an unknown id is not abandoned', await abandonHandoff(db2, 'no-such-handoff', NOW) === false);
  }

  console.log('\n-- finalize --');
  const db6 = freshDb();
  const p6 = await preflight(db6, req('alice', 100), SIGNING_KEY, CALLBACK, NOW) as any;
  const cb6 = await handleCallback(
    db6, new FakeLastFm('alice') as any,
    { state: p6.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
  ) as any;

  let fin = await finalize(db6, p6.handoffId, 'k', 'd', NOW);
  check('refuses to activate with no chunks',
    !fin.ok && (fin as any).reason === 'incomplete_upload', fin);

  await addChunks(db6, cb6.jobId, [[0, 50], [60, 100]]);
  fin = await finalize(db6, p6.handoffId, 'k', 'd', NOW);
  check('refuses a gap between chunks',
    !fin.ok && (fin as any).reason === 'incomplete_upload', fin);

  await db6.run('DELETE FROM chunks WHERE job_id = ?', [cb6.jobId]);
  await addChunks(db6, cb6.jobId, [[0, 60], [50, 100]]);
  fin = await finalize(db6, p6.handoffId, 'k', 'd', NOW);
  check('refuses overlapping chunks', !fin.ok, fin);

  await db6.run('DELETE FROM chunks WHERE job_id = ?', [cb6.jobId]);
  await addChunks(db6, cb6.jobId, [[0, 50], [50, 100]], { verified: false });
  fin = await finalize(db6, p6.handoffId, 'k', 'd', NOW);
  check('refuses unverified chunks', !fin.ok, fin);

  await db6.run('DELETE FROM chunks WHERE job_id = ?', [cb6.jobId]);
  await addChunks(db6, cb6.jobId, [[0, 50], [50, 90]]);
  fin = await finalize(db6, p6.handoffId, 'k', 'd', NOW);
  check('refuses when chunks do not cover every track', !fin.ok, fin);

  await db6.run('DELETE FROM chunks WHERE job_id = ?', [cb6.jobId]);
  await addChunks(db6, cb6.jobId, [[0, 50], [50, 100]]);
  fin = await finalize(db6, p6.handoffId, 'manifest-key', 'manifest-digest', NOW);
  check('activates on a complete contiguous upload', fin.ok, fin);
  const activeJob = await db6.first<any>('SELECT * FROM jobs WHERE id = ?', [cb6.jobId]);
  check('job is now active', activeJob.state === 'active');
  check('manifest recorded', activeJob.manifest_key === 'manifest-key');
  check('job is immediately schedulable', activeJob.next_eligible_at <= NOW);
  hrow = await db6.first<any>('SELECT * FROM handoffs WHERE id = ?', [p6.handoffId]);
  check('handoff terminal', hrow.state === 'active');
  check('handoff released its username lock', hrow.live_username === null);
  check('job holds the username lock instead', activeJob.live_username === 'alice');

  const refin = await finalize(db6, p6.handoffId, 'manifest-key', 'manifest-digest', NOW);
  check('finalize is idempotent when the response was lost',
    refin.ok && (refin as any).alreadyActive === true, refin);

  console.log('\n-- reaping --');
  const db7 = freshDb();
  const p7 = await preflight(db7, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
  const cb7 = await handleCallback(
    db7, new FakeLastFm('alice') as any,
    { state: p7.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
  ) as any;
  check('nothing reaped before expiry', (await reapExpiredHandoffs(db7, NOW)) === 0);
  const reaped = await reapExpiredHandoffs(db7, NOW + 7200);
  check('expired handoff reaped', reaped === 1, reaped);
  const abandoned = await db7.first<any>('SELECT * FROM jobs WHERE id = ?', [cb7.jobId]);
  check('abandoned job cancelled', abandoned.state === 'cancelled');
  check('abandoned credential destroyed', abandoned.session_key_ct === null);
  check('abandoned job released its slot', abandoned.live_username === null);

  // The cron tick shares one query budget with the reaper, so it asks for a
  // few at a time (#211): the oldest expiries first, the rest on a later tick.
  const dbLimit = freshDb();
  const staggered: string[] = [];
  for (const [n, user] of ['amy', 'ben', 'cat'].entries()) {
    // eslint-disable-next-line no-await-in-loop
    const p = await preflight(dbLimit, req(user), SIGNING_KEY, CALLBACK, NOW + 30 - 10 * n) as any;
    staggered.push(p.handoffId);
  }
  const handoffState = async (id: string) => (await dbLimit.first<any>(
    'SELECT state FROM handoffs WHERE id = ?', [id],
  )).state;
  check('a limited reap stops at its limit', (await reapExpiredHandoffs(dbLimit, NOW + 7200, 2)) === 2);
  check('having taken the oldest expiries first',
    (await handoffState(staggered[2])) === 'failed' && (await handoffState(staggered[1])) === 'failed'
      && (await handoffState(staggered[0])) === 'issued',
    await Promise.all(staggered.map(handoffState)));
  check('the rest are reaped next time', (await reapExpiredHandoffs(dbLimit, NOW + 7200, 2)) === 1
    && (await handoffState(staggered[0])) === 'failed');

  // A reaper firing while a finalize commits must not undo a live job.
  const db8 = freshDb();
  const p8 = await preflight(db8, req('alice', 10), SIGNING_KEY, CALLBACK, NOW) as any;
  const cb8 = await handleCallback(
    db8, new FakeLastFm('alice') as any,
    { state: p8.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
  ) as any;
  await addChunks(db8, cb8.jobId, [[0, 10]]);
  await db8.run('UPDATE handoffs SET chunk_count = 1 WHERE id = ?', [p8.handoffId]);
  await finalize(db8, p8.handoffId, 'k', 'd', NOW);
  await failHandoff(db8, p8.handoffId, 'reaped', NOW + 7200);
  const survivor = await db8.first<any>('SELECT * FROM jobs WHERE id = ?', [cb8.jobId]);
  check('a late reaper cannot kill an active job', survivor.state === 'active', survivor.state);
  check('a late reaper cannot destroy a live credential', survivor.session_key_ct !== null);

  console.log('\n-- a handoff without a username --');
  {
    /*
      The handover is chosen before the browser has signed in to Last.fm, so
      it may have no username to commit to. The slot is reserved all the same,
      and the account is whichever one Last.fm says authorised.
    */
    const anon = freshDb();
    const a1 = await preflight(anon, req(''), SIGNING_KEY, CALLBACK, NOW) as any;
    check('an anonymous preflight succeeds', a1.ok, a1);
    const row = await anon.first<any>('SELECT * FROM handoffs WHERE id = ?', [a1.handoffId]);
    check('its row has no username yet', row.username === '', row.username);
    check('and holds no account lock', row.live_username === null, row.live_username);
    const a2 = await preflight(anon, req(''), SIGNING_KEY, CALLBACK, NOW) as any;
    check('a second anonymous preflight is not refused as already live', a2.ok, a2);

    const full = freshDb();
    await full.run('UPDATE control SET max_concurrent_jobs = 1 WHERE id = 1');
    await preflight(full, req('alice'), SIGNING_KEY, CALLBACK, NOW);
    const refused = await preflight(full, req(''), SIGNING_KEY, CALLBACK, NOW);
    check('an anonymous preflight still respects capacity',
      !refused.ok && (refused as any).reason === 'at_capacity', refused);

    const adopt = freshDb();
    const p = await preflight(adopt, req(''), SIGNING_KEY, CALLBACK, NOW) as any;
    const cbAnon = await handleCallback(
      adopt, new FakeLastFm('Alice') as any,
      { state: p.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
    ) as any;
    check('the callback succeeds', cbAnon.ok, cbAnon);
    check('and reports Last.fm\'s spelling of the user', cbAnon.username === 'Alice', cbAnon);
    const adopted = await adopt.first<any>('SELECT * FROM handoffs WHERE id = ?', [p.handoffId]);
    check('the handoff adopts the Last.fm user',
      adopted.username === 'alice' && adopted.live_username === 'alice', adopted);
    const adoptedJob = await adopt.first<any>('SELECT * FROM jobs WHERE id = ?', [cbAnon.jobId]);
    check('and so does its job',
      adoptedJob.username === 'alice' && adoptedJob.live_username === 'alice', adoptedJob);
    const replayAnon = await handleCallback(
      adopt, new FakeLastFm('Alice') as any,
      { state: p.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
    ) as any;
    check('a replay reports the adopted user',
      replayAnon.ok && replayAnon.alreadyDone && replayAnon.username === 'alice', replayAnon);
    // One anonymous link works on anyone who clicks it, so this is the case
    // the token check matters most for.
    const stolenAnon = await handleCallback(
      adopt, new FakeLastFm('mallory') as any,
      { state: p.state, token: 'attacker-junk' }, SIGNING_KEY, CRED_KEY, NOW,
    );
    check('a replay with a different token is refused',
      !stolenAnon.ok && (stolenAnon as any).reason === 'replay', stolenAnon);

    // The per-user check could not run at preflight, so it runs here.
    const busy = freshDb();
    const live = await preflight(busy, req('alice', 10), SIGNING_KEY, CALLBACK, NOW) as any;
    const liveCb = await handleCallback(
      busy, new FakeLastFm('alice') as any,
      { state: live.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
    ) as any;
    const pb = await preflight(busy, req(''), SIGNING_KEY, CALLBACK, NOW) as any;
    const second = await handleCallback(
      busy, new FakeLastFm('ALICE') as any,
      { state: pb.state, token: 'tok2' }, SIGNING_KEY, CRED_KEY, NOW,
    );
    check('a user who already has a job is refused',
      !second.ok && (second as any).reason === 'already_live', second);
    const failedRow = await busy.first<any>('SELECT * FROM handoffs WHERE id = ?', [pb.handoffId]);
    check('that handoff is failed',
      failedRow.state === 'failed' && failedRow.failure_reason === 'already_live', failedRow);
    check('and holds no lock', failedRow.live_username === null && failedRow.job_id === null, failedRow);
    const jobs = await busy.all<any>('SELECT id FROM jobs');
    check('no second job is created', jobs.length === 1 && jobs[0].id === liveCb.jobId, jobs);
    const keys = await busy.all<any>('SELECT id FROM jobs WHERE session_key_ct IS NOT NULL');
    check('and no second credential is stored', keys.length === 1, keys);

    // A sign-in re-attaching a parked job between the check and the adoption.
    const raceDb = new DatabaseSync(':memory:');
    raceDb.exec(schemaSql());
    const racing = new NodeSql(raceDb);
    const pr = await preflight(racing, req(''), SIGNING_KEY, CALLBACK, NOW) as any;
    const origRun = racing.run.bind(racing);
    racing.run = async (query: string, params: unknown[] = []) => {
      if (query.includes('SET username = ?, live_username = ?')) {
        raceDb.prepare(
          `INSERT INTO jobs (id, username, live_username, state, algorithm_version, total_tracks,
              created_at, updated_at, credential_expires_at)
           VALUES ('reattached', 'alice', 'alice', 'paused', 1, 10, ?, ?, ?)`,
        ).run(NOW, NOW, NOW + 86400);
      }
      return origRun(query, params);
    };
    const raced = await handleCallback(
      racing, new FakeLastFm('alice') as any,
      { state: pr.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
    );
    check('a job that takes the account mid-adoption still refuses the handoff',
      !raced.ok && (raced as any).reason === 'already_live', raced);
    const racedRow = await racing.first<any>('SELECT * FROM handoffs WHERE id = ?', [pr.handoffId]);
    check('and the handoff is not left mid-flight',
      racedRow.state === 'failed' && racedRow.live_username === null, racedRow);

    // A named handoff keeps its own check.
    const named = freshDb();
    const pn = await preflight(named, req('alice'), SIGNING_KEY, CALLBACK, NOW) as any;
    const wrong = await handleCallback(
      named, new FakeLastFm('mallory') as any,
      { state: pn.state, token: 'tok' }, SIGNING_KEY, CRED_KEY, NOW,
    );
    check('a named handoff still refuses another account',
      !wrong.ok && (wrong as any).reason === 'username_mismatch', wrong);
  }

  console.log('\n-- misc --');
  check('sha256 is stable', (await sha256Hex(new TextEncoder().encode('abc')))
    === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  check('username normalisation folds case only',
    normalizeUsername('  MixedCase  ') === 'mixedcase');

  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
