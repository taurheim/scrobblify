/**
 * Scheduler tests.
 *
 * The Last.fm client is faked so the hostile cases can actually be produced:
 * a batch that is half accepted and half daily-capped, a revoked credential,
 * an IP throttle, and — the one that matters most — a tick that dies between
 * sending a batch and recording that it sent it.
 */
import { DatabaseSync } from 'node:sqlite';
import { schemaSql, blobSchemaSql } from './schema';
import {
  Sql, SqlResult, JobRow, readControl,
  REPEATABLE_WINDOW_SECONDS, REPEATABLE_HANDOFF_WINDOW_SECONDS, unresolvedSeconds,
} from '../src/store';
import { BlobStore, gzip, uploadChunk } from '../src/chunks';
import { SqlBlobs } from '../src/blobs';
import { D1Sql, D1Database } from '../src/d1';
import { encryptCredential, sha256Hex, randomId } from '../src/crypto';
import { ALGORITHM_VERSION, MAX_TRACKS_PER_JOB } from '../src/handoff';
import { assignTimestamps } from '../src/timestamps';
import {
  utcDayStartSec, nextUtcDayStartSec, LASTFM_DAILY_CAP, BLIND_DAILY_TARGET,
} from '../../src/shared/lastfm/dailyCap';
import {
  runTick,
  TickReport,
  SchedulerEnv,
  DAILY_CAP_BACKOFF_SECONDS,
  DAY_RESUME_OFFSET_SECONDS,
  DAY_FULL_REASON,
  DAY_START_REASON,
  DAY_FULL_FAILURE,
  PROBE_BATCH_SIZE,
  MAX_BATCHES_PER_JOB_PER_TICK,
  MAX_CONSECUTIVE_FAILURES,
  LIBRARY_UNREADABLE_MAX_FAILURES,
  MAX_RECORDED_FAILURES_PER_JOB,
  RECONCILE_GRACE_SECONDS,
  matchOutcomes,
  drainJobOnDemand,
  nextRunAt,
  TICK_INTERVAL_SECONDS,
} from '../src/scheduler';
import { BatchScrobbleResult, ScrobbleEntry } from '../../src/shared/lastfm/protocol';
import { WorkerAnalytics } from '../src/analytics';

const NOW = 1_800_000_000;
const SECRET = 'test-credential-secret-0123456789';
const PRO_REQUIRED = 'Last.fm API error 33 (HTTP 403): Pro Required - The owner of this API key must have an active Pro subscription to call this method';

class NodeSql implements Sql {
  constructor(private db: DatabaseSync) {}

  async all<T>(query: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(query).all(...(params as any[])) as T[];
  }

  async first<T>(query: string, params: unknown[] = []): Promise<T | null> {
    return (this.db.prepare(query).get(...(params as any[])) ?? null) as T | null;
  }

  async run(query: string, params: unknown[] = []): Promise<SqlResult> {
    // D1 counts rows written by triggers in `changes`; SQLite's `changes()`
    // does not. Reporting the D1 number keeps a count mistake visible here.
    const before = Number((this.db.prepare('SELECT total_changes() AS n').get() as any).n);
    this.db.prepare(query).run(...(params as any[]));
    const after = Number((this.db.prepare('SELECT total_changes() AS n').get() as any).n);
    return { changes: after - before };
  }

  async batch(statements: { query: string; params?: unknown[] }[]): Promise<SqlResult[]> {
    const out: SqlResult[] = [];
    for (const s of statements) {
      // eslint-disable-next-line no-await-in-loop
      out.push(await this.run(s.query, s.params ?? []));
    }
    return out;
  }
}

class MemoryBlobs implements BlobStore {
  public data = new Map<string, Uint8Array>();

  async put(key: string, value: ArrayBuffer | Uint8Array) {
    this.data.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
  }

  async get(key: string) {
    const v = this.data.get(key);
    return v ? (v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer) : null;
  }

  async getMany(keys: string[]) {
    const out = new Map<string, ArrayBuffer>();
    for (const k of keys) {
      // eslint-disable-next-line no-await-in-loop
      const v = await this.get(k);
      if (v) { out.set(k, v); }
    }
    return out;
  }

  async delete(keys: string[]) {
    keys.forEach((k) => this.data.delete(k));
  }
}

interface SentBatch {
  entries: ScrobbleEntry[];
  sessionKey: string;
}

interface CapturedEvent {
  event: string;
  distinctId: string;
  properties: Record<string, unknown>;
}

class FakeAnalytics implements WorkerAnalytics {
  public events: CapturedEvent[] = [];

  public throwOnCapture = false;

  public hangOnCapture = false;

  async capture(
    event: string,
    distinctId: string,
    properties: Record<string, unknown>,
  ): Promise<void> {
    if (this.throwOnCapture) {
      throw new Error('analytics fake failed');
    }
    if (this.hangOnCapture) {
      await new Promise<void>(() => {});
    }
    this.events.push({ event, distinctId, properties });
  }
}

/**
 * Scriptable Last.fm. Each element of `script` decides what the next
 * `scrobbleBatch` call does.
 */
type Script =
  | { kind: 'accept' }
  | { kind: 'ignore'; from: number; code: number; message: string }
  /** Last.fm returns fewer entries than we submitted. */
  | { kind: 'truncate'; entries: number }
  | { kind: 'throw'; message: string };

class FakeLastFm {
  public sent: SentBatch[] = [];

  public recent: { artist: string; track: string; timestampSec: number }[] = [];

  public recentThrows = false;

  /** Set to make the recent-tracks lookup fail the way a revoked key does. */
  public recentThrowsRevoked = false;

  public recentCalls = 0;

  /**
   * The library's per-UTC-day totals, as `user.getRecentTracks` reports them.
   * Accepted entries are added to their day, so a job's own sends count
   * against it across ticks the way they do on Last.fm.
   */
  public stored = new Map<number, number>();

  public countCalls = 0;

  public countThrows = false;

  /** Every read refused as Last.fm does for a key whose owner has no Pro. */
  public readsRefused = false;

  constructor(public script: Script[] = []) {}

  async scrobbleBatch(entries: ScrobbleEntry[], sessionKey: string): Promise<BatchScrobbleResult> {
    this.sent.push({ entries, sessionKey });
    const step = this.script.shift() ?? { kind: 'accept' as const };
    if (step.kind === 'throw') {
      throw new Error(step.message);
    }
    const outcomes = entries.map((e, i) => {
      const ignored = step.kind === 'ignore' && i >= step.from;
      // A truncated response has no entry at this position, so the parser's
      // "accepted" is a guess, not an observation.
      const present = step.kind !== 'truncate' || i < step.entries;
      return {
        index: i,
        accepted: !ignored,
        ignoredCode: ignored ? step.code : 0,
        ignoredMessage: ignored ? step.message : '',
        present,
      };
    });
    outcomes.forEach((o, i) => {
      if (o.accepted && o.present) {
        const day = utcDayStartSec(entries[i].timestampSec);
        this.stored.set(day, (this.stored.get(day) ?? 0) + 1);
      }
    });
    return {
      accepted: outcomes.filter((o) => o.accepted).length,
      ignored: outcomes.filter((o) => !o.accepted).length,
      outcomes,
    };
  }

  async countScrobbles(_username: string, fromSec: number) {
    this.countCalls += 1;
    if (this.readsRefused) {
      throw new Error(PRO_REQUIRED);
    }
    if (this.countThrows) {
      throw new Error('Last.fm API error 8 (HTTP 200)');
    }
    return this.stored.get(utcDayStartSec(fromSec)) ?? 0;
  }

  async getRecentTracks() {
    this.recentCalls += 1;
    if (this.readsRefused) {
      throw new Error(PRO_REQUIRED);
    }
    if (this.recentThrowsRevoked) {
      throw new Error('Last.fm API error 9 (HTTP 403)');
    }
    if (this.recentThrows) {
      throw new Error('Last.fm API error 8 (HTTP 200)');
    }
    return this.recent;
  }
}

/**
 * Workers Free allows 50 D1 queries per invocation, and the cron tick shares
 * them with the handoff reaper (#211). D1 counts each `all`/`first`/`run` and
 * each `batch` (however many statements) as one query
 * (https://developers.cloudflare.com/d1/platform/limits/), so this counts at
 * the D1 binding, under the production adapters: `D1Sql` for the main
 * database and `SqlBlobs` over another `D1Sql` for the blobs. Past the limit
 * it throws, as D1 does, so a write cut off after a send shows up as a lost
 * outcome rather than only as a number.
 */
const INVOCATION_QUERY_LIMIT = 50;

class QueryMeter {
  public used = 0;

  public limit = Infinity;

  spend(n: number) {
    this.used += n;
    if (this.used > this.limit) {
      throw new Error('Too many API requests by single Worker invocation');
    }
  }
}

function changesOf(db: DatabaseSync, apply: () => void): number {
  const total = () => Number((db.prepare('SELECT total_changes() AS n').get() as any).n);
  const before = total();
  apply();
  return total() - before;
}

/** A D1 prepared statement over node:sqlite, metered when it executes. */
class CountingStatement {
  constructor(
    private db: DatabaseSync,
    private meter: QueryMeter,
    private query: string,
    private params: unknown[] = [],
  ) {}

  bind(...values: unknown[]) {
    return new CountingStatement(this.db, this.meter, this.query, values);
  }

  async all<T>() {
    this.meter.spend(1);
    return { results: this.db.prepare(this.query).all(...(this.params as any[])) as T[] };
  }

  async first<T>() {
    this.meter.spend(1);
    return (this.db.prepare(this.query).get(...(this.params as any[])) ?? null) as T | null;
  }

  async run() {
    this.meter.spend(1);
    return { meta: { changes: this.apply() } };
  }

  /** Executes without metering, for a batch that was metered as a whole. */
  apply(): number {
    return changesOf(this.db, () => { this.db.prepare(this.query).run(...(this.params as any[])); });
  }
}

class CountingD1 implements D1Database {
  constructor(private db: DatabaseSync, private meter: QueryMeter) {}

  prepare(query: string) {
    return new CountingStatement(this.db, this.meter, query);
  }

  async batch(statements: any[]) {
    this.meter.spend(1);
    // D1 batches are atomic.
    this.db.exec('BEGIN');
    try {
      const out = (statements as CountingStatement[]).map((s) => ({ meta: { changes: s.apply() } }));
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  async exec(query: string) {
    this.db.exec(query);
  }
}

/**
 * Last.fm with a library per user, so several jobs' reads each see only their
 * own plays. A job's user is the session key's suffix.
 */
class LibraryLastFm extends FakeLastFm {
  public libraries = new Map<string, { artist: string; track: string; timestampSec: number }[]>();

  /** Scrobbles already on a user's day from elsewhere, keyed `user:daySec`. */
  public elsewhere = new Map<string, number>();

  /** Entries sent per user, repeats included. */
  public sentPerUser = new Map<string, number>();

  library(user: string) {
    let lib = this.libraries.get(user);
    if (!lib) {
      lib = [];
      this.libraries.set(user, lib);
    }
    return lib;
  }

  async scrobbleBatch(entries: ScrobbleEntry[], sessionKey: string): Promise<BatchScrobbleResult> {
    const result = await super.scrobbleBatch(entries, sessionKey);
    const user = sessionKey.replace(/^sk-/, '');
    this.sentPerUser.set(user, (this.sentPerUser.get(user) ?? 0) + entries.length);
    const lib = this.library(user);
    result.outcomes.forEach((o, i) => {
      const e = entries[i];
      if (o.accepted && o.present && !lib.some((p) => p.artist === e.artist && p.track === e.track
        && p.timestampSec === e.timestampSec)) {
        lib.push({ artist: e.artist, track: e.track, timestampSec: e.timestampSec });
      }
    });
    return result;
  }

  async countScrobbles(username: string, fromSec: number) {
    this.countCalls += 1;
    if (this.readsRefused) {
      throw new Error(PRO_REQUIRED);
    }
    const day = utcDayStartSec(fromSec);
    return this.library(username).filter((p) => utcDayStartSec(p.timestampSec) === day).length
      + (this.elsewhere.get(`${username}:${day}`) ?? 0);
  }

  async getRecentTracks(username = '', fromSec = 0, toSec = Infinity) {
    this.recentCalls += 1;
    if (this.readsRefused) {
      throw new Error(PRO_REQUIRED);
    }
    return this.library(username)
      .filter((p) => p.timestampSec >= fromSec && p.timestampSec <= toSec)
      .sort((a, b) => b.timestampSec - a.timestampSec)
      .slice(0, 200);
  }
}

/** Shared stores for several jobs, metered at D1 as one invocation per tick. */
function multiJobWorld() {
  const meter = new QueryMeter();
  const mainDb = new DatabaseSync(':memory:');
  mainDb.exec(schemaSql());
  const blobDb = new DatabaseSync(':memory:');
  blobDb.exec(blobSchemaSql());
  const sql = new D1Sql(new CountingD1(mainDb, meter));
  const blobs = new SqlBlobs(new D1Sql(new CountingD1(blobDb, meter)));
  const fake = new LibraryLastFm();
  const analytics = new FakeAnalytics();
  const env: SchedulerEnv = {
    sql,
    blobs,
    lastfm: fake as any,
    credentialSecret: SECRET,
    analytics,
  };
  return {
    meter,
    env,
    shared: {
      sql, blobs, fake, analytics,
    },
    /** One cron invocation, measured. A throw is returned, not raised. */
    async tick(nowSec: number, limit = INVOCATION_QUERY_LIMIT) {
      meter.used = 0;
      meter.limit = limit;
      let error: string | null = null;
      let report: TickReport | null = null;
      try {
        report = await runTick(env, nowSec);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      const used = meter.used;
      meter.limit = Infinity;
      return { used, error, report };
    },
  };
}

type TickResult = { used: number; error: string | null; report: TickReport | null };

/**
 * Inside the invocation, with no throw and no error reported, and counted by
 * the scheduler exactly as D1 saw it.
 */
function withinLimit(x: TickResult): boolean {
  return x.error === null && x.used <= INVOCATION_QUERY_LIMIT
    && x.report?.queries === x.used && x.report.errors.length === 0;
}

function worstTick(ticks: TickResult[]) {
  return {
    worst: Math.max(...ticks.map((x) => x.used)),
    errors: ticks.flatMap((x) => (x.error ? [x.error] : (x.report?.errors ?? []))),
    miscounted: ticks.filter((x) => x.report && x.report.queries !== x.used).length,
  };
}

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

function freshSql(): Sql {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql());
  return new NodeSql(db);
}

function trackLines(count: number, originalTimestampSec: number, pin?: {
  index: number; sec: number;
}, nameLength = 0, spacingSec = 0): Uint8Array {
  const lines: string[] = [];
  // Worst-case names, as test/jobsize.test.ts seeds them for the blob store.
  const pad = (s: string) => (nameLength > 0 ? s.padEnd(nameLength, 'x') : s);
  for (let i = 0; i < count; i += 1) {
    const pinned = pin !== undefined && pin.index === i;
    lines.push(JSON.stringify({
      artist: pad(`Artist ${i}`),
      track: pad(`Track ${i}`),
      album: nameLength > 0 ? pad(`Album ${i}`) : 'An Album',
      originalTimestampSec: pinned ? pin.sec : originalTimestampSec + i * spacingSec,
      ...(pinned ? { reTagged: true } : {}),
    }));
  }
  return new TextEncoder().encode(lines.join('\n'));
}

interface Harness {
  env: SchedulerEnv;
  sql: Sql;
  blobs: BlobStore;
  fake: FakeLastFm;
  analytics: FakeAnalytics;
  jobId: string;
  job(): Promise<any>;
}

async function harness(options: {
  total?: number;
  script?: Script[];
  /** Days ago the listens happened. Large values force synthetic timestamps. */
  originalDaysAgo?: number;
  /** A re-tagged track carrying an idempotency pin, at this blob index. */
  pin?: { index: number; sec: number };
  /** Pad artist, track and album to this many characters (0 keeps them short). */
  nameLength?: number;
  /** Seconds between consecutive tracks' original dates (0: all the same). */
  spacingSec?: number;
  job?: Partial<Record<string, unknown>>;
  /** Seed into another harness's stores, so one tick sees several jobs. */
  shared?: { sql: Sql; blobs: BlobStore; fake: FakeLastFm; analytics: FakeAnalytics };
  /** Also the session key's suffix (`sk-<username>`), so a fake can tell users apart. */
  username?: string;
} = {}): Promise<Harness> {
  const total = options.total ?? 120;
  const sql = options.shared?.sql ?? freshSql();
  const blobs = options.shared?.blobs ?? new MemoryBlobs();
  const fake = options.shared?.fake ?? new FakeLastFm(options.script ?? []);
  const analytics = options.shared?.analytics ?? new FakeAnalytics();
  const jobId = randomId();
  const username = options.username ?? 'listener';

  const cred = await encryptCredential(options.username ? `sk-${username}` : 'sk-abc', SECRET, jobId);
  const columns: Record<string, unknown> = {
    id: jobId,
    username,
    live_username: username,
    state: 'active',
    algorithm_version: ALGORITHM_VERSION,
    total_tracks: total,
    session_key_ct: cred.ciphertext,
    session_key_iv: cred.iv,
    created_at: NOW,
    updated_at: NOW,
    credential_expires_at: NOW + 60 * 86400,
    ...(options.job ?? {}),
  };
  const names = Object.keys(columns);
  await sql.run(
    `INSERT INTO jobs (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
    names.map((n) => columns[n]),
  );

  const raw = trackLines(
    total, NOW - (options.originalDaysAgo ?? 400) * 86400, options.pin, options.nameLength, options.spacingSec,
  );
  const compressed = await gzip(raw);
  const buf = compressed.buffer.slice(
    compressed.byteOffset,
    compressed.byteOffset + compressed.byteLength,
  ) as ArrayBuffer;
  const up = await uploadChunk(sql, blobs, {
    jobId,
    chunkIndex: 0,
    startIndex: 0,
    digest: await sha256Hex(compressed),
    entryCount: total,
    compressed: buf,
  }, NOW);
  if (!up.ok) {
    throw new Error(`seed upload failed: ${JSON.stringify(up)}`);
  }

  const env: SchedulerEnv = {
    sql, blobs, lastfm: fake as any, credentialSecret: SECRET, analytics,
  };
  return {
    env,
    sql,
    blobs,
    fake,
    analytics,
    jobId,
    job: async () => sql.first<JobRow>('SELECT * FROM jobs WHERE id = ?', [jobId]),
  };
}

async function main() {
  console.log('\n-- happy path --');
  {
    const h = await harness({ total: 120 });
    const report = await runTick(h.env, NOW);
    check('a tick runs the job', report.jobsRun === 1, report);
    check('it sends 50, 50 then the remaining 20',
      h.fake.sent.length === 3, h.fake.sent.length);
    check('batches are 50 wide', h.fake.sent[0].entries.length === 50);
    const job = await h.job();
    check('cursor advanced over everything accepted', job.cursor === 120, job.cursor);
    check('scrobbled count matches', job.scrobbled_count === 120, job.scrobbled_count);
    check('job completed', job.state === 'completed', job.state);
    check('credential deleted on completion', job.session_key_ct === null);
    check('live_username released', job.live_username === null);
    check('a purge date is set', job.purge_after > NOW);
    check('the correct session key was used', h.fake.sent[0].sessionKey === 'sk-abc');
    const stamps = h.fake.sent.flatMap((s) => s.entries.map((e) => e.timestampSec));
    check('every timestamp across the job is unique',
      new Set(stamps).size === stamps.length, stamps.length - new Set(stamps).size);
    check('no timestamp is in the future', stamps.every((t) => t < NOW));
    const batches = await h.sql.all<any>('SELECT * FROM batches WHERE job_id = ?', [h.jobId]);
    check('every batch settled', batches.every((b) => b.state === 'settled'), batches.length);
    const started = h.analytics.events.find((event) => event.event === 'scrobble_started');
    check('a new background job emits the established start event', !!started, h.analytics.events);
    check('worker lifecycle uses the Last.fm username as distinct_id',
      started?.distinctId === 'listener', started);
    check('worker lifecycle identifies background execution without listening details',
      started?.properties.execution === 'background'
      && started.properties.job_id === h.jobId
      && JSON.stringify(started.properties).includes('Artist') === false,
      started);
    const completed = h.analytics.events.find((event) => event.event === 'scrobble_completed');
    check('completion is emitted after the persistent job reaches its end', !!completed,
      h.analytics.events);
    check('completion reports lineage-stable progress',
      completed?.properties.original_total_tracks === 120
      && completed.properties.total_succeeded === 120
      && completed.properties.completion_pct === 100
      && completed.properties.is_resumed === false
      && completed.properties.previously_scrobbled === 0
      && completed.properties.scrobbled_tracks === 120
      && completed.properties.failed_tracks === 0,
      completed);
  }

  console.log('\n-- analytics failures do not alter scheduler results --');
  {
    const h = await harness({ total: 50 });
    h.analytics.throwOnCapture = true;
    const report = await runTick(h.env, NOW);
    const job = await h.job();
    check('the job still completes', job.state === 'completed', job.state);
    check('all accepted tracks are still counted', report.scrobbled === 50, report);
  }

  console.log('\n-- stalled analytics delivery does not stall scrobbling --');
  {
    const h = await harness({ total: 50 });
    h.analytics.hangOnCapture = true;
    const completed = await Promise.race([
      runTick(h.env, NOW).then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 50); }),
    ]);
    check('the scheduler does not await analytics delivery', completed);
    const job = await h.job();
    check('the job still reaches its persistent terminal state', job.state === 'completed', job.state);
  }

  console.log('\n-- a continued persistent job emits resumed progress --');
  {
    const h = await harness({
      total: 100,
      job: { cursor: 40, scrobbled_count: 35, failed_count: 5 },
    });
    await runTick(h.env, NOW);
    const resumed = h.analytics.events.find((event) => event.event === 'scrobble_resumed');
    check('an already-advanced job emits resumed rather than started', !!resumed,
      h.analytics.events);
    check('resumed progress uses the original persistent denominator',
      resumed?.properties.original_total_tracks === 100
      && resumed.properties.previously_scrobbled === 35
      && resumed.properties.total_succeeded === 35
      && resumed.properties.completion_pct === 35
      && resumed.properties.is_resumed === true,
      resumed);
  }

  console.log('\n-- the mapping is durable before the send --');
  {
    // If this ordering is wrong, a crash mid-send leaves scrobbles on Last.fm
    // that nothing in D1 can identify, and they get sent again.
    const h = await harness({ total: 50 });
    let stateAtSendTime: string | null = null;
    const realSend = h.fake.scrobbleBatch.bind(h.fake);
    (h.fake as any).scrobbleBatch = async (e: ScrobbleEntry[], k: string) => {
      const row = await h.sql.first<any>('SELECT state FROM batches WHERE job_id = ?', [h.jobId]);
      stateAtSendTime = row ? row.state : null;
      return realSend(e, k);
    };
    await runTick(h.env, NOW);
    check('the batch row exists before the request goes out', stateAtSendTime === 'sending',
      stateAtSendTime);
  }

  console.log('\n-- daily cap part-way through a batch --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'ignore', from: 20, code: 5, message: 'Daily scrobble limit exceeded' }],
    });
    const report = await runTick(h.env, NOW);
    const job = await h.job();
    check('only the accepted prefix advances the cursor', job.cursor === 20, job.cursor);
    check('the capped tail is not counted as scrobbled', job.scrobbled_count === 20, job.scrobbled_count);
    check('the capped tail is not counted as failed', job.failed_count === 0, job.failed_count);
    check('no capped track is recorded as a permanent failure',
      (await h.sql.all('SELECT 1 FROM failures WHERE job_id = ?', [h.jobId])).length === 0);
    check('the job stays active', job.state === 'active', job.state);
    check('it backs off a day, not to the next tick',
      job.next_eligible_at === NOW + DAILY_CAP_BACKOFF_SECONDS, job.next_eligible_at);
    check('it will probe before resuming full rate', job.probing === 1);
    check('the tick stopped sending for that job', h.fake.sent.length === 1, h.fake.sent.length);
    check('the reason is surfaced', /daily/i.test(job.state_reason || ''), job.state_reason);
    check('report counts only what was accepted', report.scrobbled === 20, report);
    const ignored = h.analytics.events.find((event) => event.event === 'scrobble_ignored');
    check('ignored telemetry contains aggregate counts and code only',
      ignored?.properties.ignored_count === 30
      && JSON.stringify(ignored.properties).includes('Artist') === false
      && JSON.stringify(ignored.properties).includes('Track') === false,
      ignored);
    const limited = h.analytics.events.find((event) => event.event === 'scrobble_rate_limited');
    check('the Last.fm daily cap is truthfully reported as a background rate limit',
      limited?.properties.reason === 'lastfm_daily_limit', limited);

    // The point of recording this is to answer whether the cap resets on a
    // clock or a rolling window — which decides whether the blind 24h wait is
    // correct or is costing every capped user most of a day.
    const hit = await h.sql.all<any>(
      "SELECT * FROM audit WHERE job_id = ? AND event = 'daily_cap_hit'", [h.jobId],
    );
    check('the cap is recorded for measurement', hit.length === 1, hit.length);
    check('with the time it happened', hit[0].created_at === NOW, hit[0].created_at);
    check('and what had been sent by then',
      JSON.parse(hit[0].detail).scrobbledBeforeCap === 20, hit[0].detail);
  }

  console.log('\n-- probing --');
  {
    const capAt = NOW - 30 * 3600;
    const h = await harness({
      total: 120,
      job: { probing: 1, daily_window_start: capAt },
    });
    await runTick(h.env, NOW);
    check('a probe is small', h.fake.sent[0].entries.length === PROBE_BATCH_SIZE,
      h.fake.sent[0].entries.length);
    check('a probe is a single batch', h.fake.sent.length === 1, h.fake.sent.length);
    const job = await h.job();
    check('a successful probe clears the flag', job.probing === 0);
    check('and clears the stale reason', job.state_reason === null);
    check('a successful probe reports cooldown completion',
      h.analytics.events.some((event) => event.event === 'scrobble_rate_limit_cooldown_complete'));
    check('a successful probe reports recovery',
      h.analytics.events.some((event) => event.event === 'scrobble_rate_limit_recovered'));

    // Paired with `daily_cap_hit`, this bounds the real reset interval: the
    // cap lifted somewhere between the previous failed probe and here.
    const lifted = await h.sql.all<any>(
      "SELECT * FROM audit WHERE job_id = ? AND event = 'daily_cap_lifted'", [h.jobId],
    );
    check('the recovery is recorded', lifted.length === 1, lifted.length);
    check('with how long the cap lasted',
      JSON.parse(lifted[0].detail).cappedForSeconds === NOW - capAt, lifted[0].detail);
  }
  {
    const h = await harness({
      total: 120,
      job: { probing: 1 },
      script: [{ kind: 'ignore', from: 0, code: 5, message: 'Daily scrobble limit exceeded' }],
    });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('a failed probe stays probing', job.probing === 1);
    check('a failed probe advances nothing', job.cursor === 0, job.cursor);
    check('a failed probe backs off again',
      job.next_eligible_at === NOW + DAILY_CAP_BACKOFF_SECONDS);
  }

  console.log('\n-- permanent per-track rejection --');
  {
    const h = await harness({
      total: 50,
      script: [{ kind: 'ignore', from: 48, code: 1, message: 'Artist ignored' }],
    });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('the cursor advances past permanent failures too', job.cursor === 50, job.cursor);
    check('they are counted as failed', job.failed_count === 2, job.failed_count);
    check('they are not counted as scrobbled', job.scrobbled_count === 48, job.scrobbled_count);
    const rows = await h.sql.all<any>('SELECT * FROM failures WHERE job_id = ? ORDER BY track_index', [h.jobId]);
    check('the rejected tracks are recorded for the user', rows.length === 2, rows.length);
    check('with their real names', rows[0].artist === 'Artist 48', rows[0]);
    check('with the reason', rows[0].reason === 'Artist ignored', rows[0].reason);
    check('with the code', rows[0].ignore_code === 1);
    check('the job still completes', job.state === 'completed', job.state);
  }

  console.log('\n-- our own timestamp bug is surfaced, not swallowed --');
  {
    const h = await harness({
      total: 50,
      script: [{ kind: 'ignore', from: 0, code: 3, message: 'Timestamp too old' }],
    });
    await runTick(h.env, NOW);
    const audits = await h.sql.all<any>(
      "SELECT * FROM audit WHERE job_id = ? AND event = 'timestamp_rejected'", [h.jobId],
    );
    check('a timestamp rejection raises an audit entry', audits.length === 1, audits.length);
  }

  console.log('\n-- a refused pin is terminal, not a stall --');
  {
    /*
      An inherited pin is the only second that track can ever be sent under:
      any other risks landing beside a play the browser already stored. So the
      worker sends the doomed second, Last.fm answers code 3, and that refusal
      has to be final. Treating it as an ordinary bad assignment would re-send
      the same second forever and park the job for a human who has no way to
      change the answer.
    */
    const pinSec = NOW - 20 * 86400;
    const h = await harness({
      total: 1,
      pin: { index: 0, sec: pinSec },
      script: [{ kind: 'ignore', from: 0, code: 3, message: 'Timestamp too old' }],
    });
    await runTick(h.env, NOW);
    check('the doomed pin was sent unchanged, not replaced with a fresh second',
      h.fake.sent[0].entries[0].timestampSec === pinSec, h.fake.sent[0].entries[0]);
    const job = await h.job();
    check('the cursor advances past it', job.cursor === 1, job.cursor);
    check('it is reported as a failure', job.failed_count === 1, job.failed_count);
    check('the job is not parked for a human', job.state !== 'needs_attention', job.state);
    check('it finishes instead', job.state === 'completed', job.state);
    const rows = await h.sql.all<any>('SELECT * FROM failures WHERE job_id = ?', [h.jobId]);
    check('the user is told which track it was', rows.length === 1 && rows[0].track === 'Track 0',
      rows);
    const audits = await h.sql.all<any>(
      "SELECT * FROM audit WHERE job_id = ? AND event = 'pinned_retry_refused'", [h.jobId],
    );
    check('and the refusal is observable in the audit log', audits.length === 1, audits.length);
    check('it is not filed as our own assignment being wrong',
      (await h.sql.all<any>(
        "SELECT * FROM audit WHERE job_id = ? AND event = 'timestamp_rejected'", [h.jobId],
      )).length === 0);
  }

  console.log('\n-- the same rejection without a pin still stalls --');
  {
    /*
      The counterpart. Codes 3 and 4 stay non-terminal for seconds this worker
      chose, because those are reassignable and discarding the track would lose
      a play nothing has ever sent.
    */
    const h = await harness({
      total: 1,
      script: [{ kind: 'ignore', from: 0, code: 3, message: 'Timestamp too old' }],
    });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('the cursor does not advance', job.cursor === 0, job.cursor);
    check('nothing is written off', job.failed_count === 0, job.failed_count);
    check('a human is asked', job.state === 'needs_attention', job.state);
  }

  console.log('\n-- revoked credential --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Last.fm API error 9 (HTTP 403)' }],
    });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('the job parks for re-auth', job.state === 'needs_reauth', job.state);
    check('the dead credential is deleted', job.session_key_ct === null && job.session_key_iv === null);
    check('the slot is released', job.live_username === null);
    check('it does not keep retrying', h.fake.sent.length === 1, h.fake.sent.length);
    check('the breaker was not tripped', (await readControl(h.sql)).breaker_open_until === 0);
  }

  console.log('\n-- IP rate limit is global --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Last.fm API error 29 (HTTP 429)' }],
    });
    await runTick(h.env, NOW);
    const control = await readControl(h.sql);
    check('the breaker opens', control.breaker_open_until > NOW, control);
    check('the trip is counted', control.breaker_trip_count === 1);
    const job = await h.job();
    check('the job itself is not blamed', job.state === 'active', job.state);
    check('and is not marked as failing', job.consecutive_failures === 0);
    const audits = await h.sql.all<any>("SELECT * FROM audit WHERE event = 'breaker_tripped'");
    check('the active job count is recorded, since that is the unknown',
      audits.length === 1 && JSON.parse(audits[0].detail).activeJobs === 1, audits[0]);
    const limited = h.analytics.events.find((event) => event.event === 'scrobble_rate_limited');
    check('the shared Last.fm IP throttle emits the established rate-limit event',
      limited?.properties.reason === 'lastfm_ip_rate_limit', limited);
    check('a circuit-breaker cooldown is not mislabeled as browser retry exhaustion',
      !h.analytics.events.some((event) => event.event === 'scrobble_rate_limit_gave_up'),
      h.analytics.events);

    const second = await runTick(h.env, NOW);
    check('the next tick does nothing while the breaker is open',
      second.jobsRun === 0 && /breaker/i.test(second.skipped || ''), second);
  }

  console.log('\n-- suspended API key halts everything --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Last.fm API error 26 (HTTP 403)' }],
    });
    await runTick(h.env, NOW);
    const control = await readControl(h.sql);
    check('the worker halts globally', control.halted === 1, control);
    const second = await runTick(h.env, NOW);
    check('and stays halted', second.jobsRun === 0 && /halted/i.test(second.skipped || ''), second);
  }

  console.log('\n-- network failure --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('the job is retried, not parked', job.state === 'active', job.state);
    check('the failure is counted', job.consecutive_failures === 1, job.consecutive_failures);
    check('it backs off', job.next_eligible_at > NOW, job.next_eligible_at);
    check('the cursor does not move', job.cursor === 0, job.cursor);
    const batch = await h.sql.first<any>('SELECT * FROM batches WHERE job_id = ?', [h.jobId]);
    check('the batch stays in flight, because we cannot tell what happened',
      batch.state === 'sending', batch.state);
    const network = h.analytics.events.find((event) => event.event === 'scrobble_network_error');
    check('the transient transport failure emits the established network event',
      network?.properties.attempted_count === 50, network);
    check('network telemetry contains aggregate context only',
      JSON.stringify(network?.properties).includes('Artist') === false
      && JSON.stringify(network?.properties).includes('Track') === false,
      network);
  }

  console.log('\n-- repeated failure parks the job --');
  {
    const h = await harness({
      total: 120,
      job: { consecutive_failures: 9 },
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('ten consecutive failures needs a human', job.state === 'needs_attention', job.state);
  }

  console.log('\n-- reconciling a tick that died mid-send --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    const inFlight = await h.sql.first<any>('SELECT * FROM batches WHERE job_id = ?', [h.jobId]);
    const assigned = JSON.parse(inFlight.assigned_timestamps);
    check('the mapping survived the crash', assigned.length === 50);

    // Last.fm actually stored them: the request landed, the response did not.
    h.fake.recent = assigned.map((a: any) => ({
      artist: a.artist, track: a.track, timestampSec: a.timestampSec,
    }));
    const later = NOW + 7200;
    const report = await runTick(h.env, later);
    check('reconciliation ran', h.fake.recentCalls === 1, h.fake.recentCalls);
    const job = await h.job();
    check('the recovered batch advances the cursor', job.cursor >= 50, job.cursor);
    check('it is counted as scrobbled', job.scrobbled_count >= 50, job.scrobbled_count);
    const first = h.fake.sent[1];
    check('the recovered tracks are not sent again',
      first.entries[0].track === 'Track 50', first.entries[0].track);
    const settled = await h.sql.first<any>('SELECT * FROM batches WHERE id = ?', [inFlight.id]);
    check('the batch is marked reconciled', settled.state === 'reconciled', settled.state);
    check('a reconciliation audit entry exists',
      (await h.sql.all("SELECT 1 FROM audit WHERE event = 'reconciled'")).length === 1);
    check('the tick still did useful work afterwards', report.scrobbled > 0, report);
  }

  console.log('\n-- reconciliation finds nothing --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    h.fake.recent = [];
    await runTick(h.env, NOW + 7200);
    const job = await h.job();
    // At-least-once: an unconfirmed track is re-sent. A duplicate is visible
    // and removable; a dropped track is neither.
    check('unconfirmed tracks are re-sent from the same cursor',
      h.fake.sent[1].entries[0].track === 'Track 0', h.fake.sent[1].entries[0].track);
    check('every track is counted exactly once despite the re-send',
      job.scrobbled_count === 120, job.scrobbled_count);
    check('the job still finishes', job.state === 'completed', job.state);
  }

  console.log('\n-- a play found behind an unresolved one keeps its second (#195) --');
  {
    /*
      The read finds the second entry but not the first, so the cursor stays
      put and both are sent again. The second was recorded `accepted` and lost
      its second, so it went out under a fresh one beside the play already
      stored: a duplicate.
    */
    const h = await harness({
      total: 2,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    const original = h.fake.sent[0].entries;
    h.fake.recent = [{ artist: original[1].artist, track: original[1].track, timestampSec: original[1].timestampSec }];
    await runTick(h.env, NOW + 7200);
    const resent = h.fake.sent[1]?.entries ?? [];
    check('the unresolved play is repeated under its second',
      resent[0]?.track === original[0].track && resent[0].timestampSec === original[0].timestampSec,
      { original: original[0], resent: resent[0] });
    check('and so is the play already stored, which Last.fm then drops as a repeat',
      resent[1]?.track === original[1].track && resent[1].timestampSec === original[1].timestampSec,
      { original: original[1], resent: resent[1] });
    const job = await h.job();
    check('each is counted once', job.state === 'completed' && job.scrobbled_count === 2, job);
  }

  console.log('\n-- a reconciliation read cut short is not evidence of absence (#195) --');
  {
    /*
      Three full pages of the user's own listening fill the read, so it ends
      before reaching the batch's first entry while finding its second.
    */
    const h = await harness({
      total: 2,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    const original = h.fake.sent[0].entries;
    let reads = 0;
    h.fake.getRecentTracks = async () => {
      reads += 1;
      const page = Array.from({ length: 200 }, (_, i) => ({
        artist: `Other ${reads}-${i}`, track: `Other ${reads}-${i}`, timestampSec: original[1].timestampSec,
      }));
      if (reads === 1) {
        page[0] = { artist: original[1].artist, track: original[1].track, timestampSec: original[1].timestampSec };
      }
      return page;
    };
    await runTick(h.env, NOW + 7200);
    const audit = await h.sql.first<{ detail: string }>(
      "SELECT detail FROM audit WHERE job_id = ? AND event = 'reconciled'", [h.jobId],
    );
    check('the reconciliation says its read was cut short',
      !!audit && JSON.parse(audit.detail).truncated === true, audit);
    const resent = h.fake.sent[1]?.entries ?? [];
    check('every entry is repeated under the second it was sent with',
      resent.length === 2 && resent.every((e, n) => e.timestampSec === original[n].timestampSec),
      { original, resent });
  }

  console.log('\n-- reconciliation lookup itself fails --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    h.fake.recentThrows = true;
    const before = h.fake.sent.length;
    await runTick(h.env, NOW + 7200);
    const batch = await h.sql.first<any>('SELECT * FROM batches WHERE job_id = ?', [h.jobId]);
    check('an inconclusive lookup leaves the batch in flight', batch.state === 'sending',
      batch.state);
    check('it is not read as "nothing was stored"', batch.accepted_count === null);
    /*
      And nothing else is sent while it is unknown.

      The cursor has not advanced, so the next batch would be the same fifty
      tracks — with fresh synthetic seconds, because assignTimestamps allocates
      anew. If the unresolved request did land, that is fifty duplicated plays.
      An earlier version of this test asserted the opposite ("the job keeps
      working rather than stalling"), which is precisely the bug: working
      through an unknown is guessing.
    */
    check('nothing further is sent while its fate is unknown',
      h.fake.sent.length === before, h.fake.sent.length - before);
    const job = await h.job();
    check('the cursor stays put', job.cursor === 0, job.cursor);
    check('the failure is counted', job.consecutive_failures > 0, job.consecutive_failures);
    check('and it backs off rather than retrying immediately',
      job.next_eligible_at > NOW + 7200, job.next_eligible_at);
    check('the job is not parked yet', job.state === 'active', job.state);
  }

  console.log('\n-- a batch inside the reconciliation grace period is simply waited out --');
  {
    /*
      A scrobble accepted moments before the tick died is not queryable yet, so
      reconcile does not even look. Waiting is the normal path after a crash
      and must not spend one of the job's ten attempts, or a few crashes would
      park a perfectly healthy job for a human.
    */
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    const before = h.fake.sent.length;
    const seeded = (await h.job()).consecutive_failures;
    // Late enough that the job is eligible again after the seeding network
    // error's own backoff, but still inside the 120s reconciliation grace.
    const later = NOW + 70;
    await runTick(h.env, later);
    check('nothing is sent on top of the in-flight batch',
      h.fake.sent.length === before, h.fake.sent.length - before);
    check('and no lookup was even attempted', h.fake.recentCalls === 0, h.fake.recentCalls);
    const job = await h.job();
    check('waiting is not counted as a failure',
      job.consecutive_failures === seeded, [job.consecutive_failures, seeded]);
    check('it waits for the grace period to elapse',
      job.next_eligible_at > NOW + RECONCILE_GRACE_SECONDS, job.next_eligible_at - NOW);
    const batch = await h.sql.first<any>('SELECT * FROM batches WHERE job_id = ?', [h.jobId]);
    check('the batch is still in flight', batch.state === 'sending', batch.state);
  }

  console.log('\n-- corrected names still reconcile --');
  {
    const h = await harness({
      total: 60,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    const inFlight = await h.sql.first<any>('SELECT * FROM batches WHERE job_id = ?', [h.jobId]);
    const assigned = JSON.parse(inFlight.assigned_timestamps);
    // Last.fm rewrites what it stores. An exact-match reconciliation would
    // conclude the batch was lost and send all 50 again.
    h.fake.recent = assigned.map((a: any) => ({
      artist: a.artist.toUpperCase(),
      track: `  ${a.track.toUpperCase()}  `,
      timestampSec: a.timestampSec,
    }));
    await runTick(h.env, NOW + 7200);
    const job = await h.job();
    check('normalised names are recognised as our own writes', job.cursor >= 50, job.cursor);
  }

  console.log('\n-- refusing work we no longer understand --');
  {
    const h = await harness({ total: 50, job: { algorithm_version: ALGORITHM_VERSION + 7 } });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('a job pinned to unknown semantics is refused', job.state === 'needs_attention', job.state);
    check('not reinterpreted', h.fake.sent.length === 0);
  }

  console.log('\n-- credential lifetime --');
  {
    const h = await harness({ total: 50, job: { credential_expires_at: NOW - 1 } });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('an expired credential parks the job', job.state === 'needs_reauth', job.state);
    check('and is deleted', job.session_key_ct === null);
    check('nothing was sent with it', h.fake.sent.length === 0);
  }
  {
    const h = await harness({ total: 50 });
    // Simulates a rotated secret or a tampered row.
    await h.sql.run('UPDATE jobs SET session_key_ct = ? WHERE id = ?', ['bogus', h.jobId]);
    await runTick(h.env, NOW);
    const job = await h.job();
    check('an undecryptable credential needs a human', job.state === 'needs_attention', job.state);
    check('and is not retried', h.fake.sent.length === 0);
    check('and is audited',
      (await h.sql.all("SELECT 1 FROM audit WHERE event = 'credential_undecryptable'")).length === 1);
  }

  console.log('\n-- a resume over an abandoned batch repeats its seconds --');
  {
    /*
      The export is not the only sender. A take-back abandons an unresolved
      batch, and if the export never completes — response lost, tab closed —
      the claim lapses and the job becomes resumable. The unresolved gate only
      blocks batches in `sending`, so the scheduler walks straight over the
      abandoned indices from the same cursor.

      Minting fresh seconds for them is what duplicates every play the lost
      request actually landed, because Last.fm deduplicates on the whole
      (artist, track, timestamp) tuple. The seconds were written down before
      the POST precisely so this case could repeat them.
    */
    const h = await harness({ total: 50, originalDaysAgo: 4000 });
    const spent = assignTimestamps(
      Array.from({ length: 50 }, (_v, i) => ({
        artist: `Artist ${i}`, track: `Track ${i}`, index: i, originalTimestampSec: 0,
      })),
      NOW - 3600,
      0,
    );
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, sent_at, created_at)
       VALUES (?, ?, 0, 0, 50, 'abandoned', ?, ?, ?)`,
      [randomId(), h.jobId, JSON.stringify(spent.assigned), NOW - 3600, NOW - 3600],
    );
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    const bySec = new Map(spent.assigned.map((a: any) => [a.index, a.timestampSec]));
    check('every re-sent track carries the second it already rode on',
      sent.every((e: any, i: number) => e.timestampSec === bySec.get(i)),
      sent.slice(0, 3).map((e: any) => e.timestampSec));
    check('so nothing that landed the first time can land twice',
      new Set(sent.map((e: any) => e.timestampSec)).size === 50);
  }

  console.log('\n-- an entry Last.fm never echoed repeats its second too --');
  {
    /*
      The batch state is not the question. Last.fm can answer with a 200 and
      simply not echo every entry it was sent; those come back `unknown`, the
      cursor stops before them, and the batch is written `settled`. Reading
      only `abandoned` batches meant that entry was re-sent under a *fresh*
      second — and an unechoed entry is exactly the case where the play may
      already be stored, since the request certainly arrived.

      Worse for reconciliation, which writes `reconciled`: its `unknown` is the
      name-rewrite case, a play that very likely *is* on the account under a
      name we could not match. Neither state is ever revisited, because
      `reconcile` selects only `sending`.
    */
    const h = await harness({ total: 50, originalDaysAgo: 4000 });
    const spent = assignTimestamps(
      Array.from({ length: 2 }, (_v, i) => ({
        artist: `Artist ${i}`, track: `Track ${i}`, index: i, originalTimestampSec: 0,
      })),
      NOW - 3600,
      0,
    );
    // Index 0 was accepted and the cursor moved over it; index 1 came back
    // with no echo at all, so the cursor stopped and it will be sent again.
    const outcomes = [
      { i: 0, s: 'accepted', t: spent.assigned[0].timestampSec },
      { i: 1, s: 'unknown', t: spent.assigned[1].timestampSec },
    ];
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, outcomes, sent_at, settled_at, created_at)
       VALUES (?, ?, 0, 0, 2, 'settled', ?, ?, ?, ?, ?)`,
      [randomId(), h.jobId, JSON.stringify(spent.assigned), JSON.stringify(outcomes),
        NOW - 3600, NOW - 3600, NOW - 3600],
    );
    await h.sql.run('UPDATE jobs SET cursor = 1, scrobbled_count = 1 WHERE id = ?', [h.jobId]);
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    check('the unechoed entry rides its original second again',
      sent[0].timestampSec === spent.assigned[1].timestampSec,
      { got: sent[0].timestampSec, want: spent.assigned[1].timestampSec });
    check('and it is the track that second belongs to',
      sent[0].track === 'Track 1', sent[0]);
  }

  console.log('\n-- but an entry Last.fm refused is re-timed, not pinned --');
  {
    /*
      A daily-limit refusal is Last.fm saying it did *not* store the play.
      There is nothing to deduplicate against, so pinning it to a second that
      goes on ageing only risks the repeat expiring — which comes back as a
      rejected timestamp, is read as our assignment being wrong, and parks the
      job for a human. Only genuinely unanswered entries are worth pinning.
    */
    const h = await harness({ total: 50, originalDaysAgo: 4000 });
    const spent = assignTimestamps(
      [{ artist: 'Artist 0', track: 'Track 0', originalTimestampSec: 0 }],
      NOW - 3600,
      0,
    );
    const outcomes = [{ i: 0, s: 'capped', c: 29, t: spent.assigned[0].timestampSec }];
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, outcomes, sent_at, settled_at, created_at)
       VALUES (?, ?, 0, 0, 1, 'settled', ?, ?, ?, ?, ?)`,
      [randomId(), h.jobId, JSON.stringify(spent.assigned), JSON.stringify(outcomes),
        NOW - 3600, NOW - 3600, NOW - 3600],
    );
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    check('a refused entry takes a fresh second',
      sent[0].timestampSec !== spent.assigned[0].timestampSec,
      { got: sent[0].timestampSec, refused: spent.assigned[0].timestampSec });
  }

  console.log('\n-- a settled batch with unreadable outcomes repeats everything --');
  {
    /*
      The row says a second was spent and cannot say what became of it. That
      is corruption rather than a state, and the safe reading of "I do not
      know" is the same one the whole mechanism is built on: repeat, because a
      repeat is free when the play landed and necessary when it did not.
    */
    const h = await harness({ total: 50, originalDaysAgo: 4000 });
    const spent = assignTimestamps(
      [{ artist: 'Artist 0', track: 'Track 0', originalTimestampSec: 0 }],
      NOW - 3600,
      0,
    );
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, outcomes, sent_at, settled_at, created_at)
       VALUES (?, ?, 0, 0, 1, 'settled', ?, ?, ?, ?, ?)`,
      [randomId(), h.jobId, JSON.stringify(spent.assigned), '{not json',
        NOW - 3600, NOW - 3600, NOW - 3600],
    );
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    check('the spent second is repeated rather than replaced',
      sent[0].timestampSec === spent.assigned[0].timestampSec,
      { got: sent[0].timestampSec, want: spent.assigned[0].timestampSec });
  }

  console.log('\n-- but not a second that belongs to a different track --');
  {
    /*
      The reuse map is keyed on an index that is rebased from batch-relative to
      absolute before it is stored. Were that rebase to regress, every second
      would land on the wrong track — plays the user never had, under times
      that look deliberate. The row carries the names it sent, so it is
      checkable, and a mismatch simply takes a fresh second.
    */
    const h = await harness({ total: 50, originalDaysAgo: 4000 });
    const spent = assignTimestamps(
      [{ artist: 'Someone Else', track: 'Not This', originalTimestampSec: 0 }],
      NOW - 3600,
      0,
    );
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, sent_at, created_at)
       VALUES (?, ?, 0, 0, 1, 'abandoned', ?, ?, ?)`,
      [randomId(), h.jobId, JSON.stringify(spent.assigned), NOW - 3600, NOW - 3600],
    );
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    check('the mismatched second is not reused',
      sent[0].timestampSec !== spent.assigned[0].timestampSec,
      { got: sent[0].timestampSec, refused: spent.assigned[0].timestampSec });
  }

  console.log('\n-- a second too old to repeat is not repeated --');
  {
    /*
      Past the window a repeat can no longer be stored at all, so pinning a
      play that may never have landed to it would guarantee the one outcome
      nobody can recover. Those take a fresh second, which risks a duplicate
      the user can delete.
    */
    const h = await harness({ total: 50, originalDaysAgo: 4000 });
    const longAgo = NOW - 13 * 86400 - 3600;
    const spent = assignTimestamps(
      [{ artist: 'Artist 0', track: 'Track 0', originalTimestampSec: 0 }],
      longAgo,
      0,
    );
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, sent_at, created_at)
       VALUES (?, ?, 0, 0, 1, 'abandoned', ?, ?, ?)`,
      [randomId(), h.jobId, JSON.stringify(spent.assigned), longAgo, longAgo],
    );
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    check('an unrepeatable second is left behind',
      sent[0].timestampSec !== spent.assigned[0].timestampSec,
      { got: sent[0].timestampSec, refused: spent.assigned[0].timestampSec });
    check('and the fresh one is actually sendable',
      NOW - sent[0].timestampSec < 13 * 86400, sent[0].timestampSec);
  }

  console.log('\n-- the immediate sender repeats what the handoff would not --');
  {
    /*
      The two senders ask different questions of the same second.

      `sendBatch` puts it out within moments of choosing it, so it should
      repeat for as long as Last.fm will still store the tuple — refusing
      earlier mints a *new* second and duplicates a play that may already be
      there. The export hands it to a browser that may not reach the track for
      a day or more, and a repeat that expires in its hands can be sent under
      no second at all, so that side keeps a margin.

      A second between the two cutoffs is where the difference shows.
    */
    const h = await harness({ total: 50, originalDaysAgo: 4000 });
    const between = NOW - 12 * 86400 - 43200;
    const spent = assignTimestamps(
      [{ artist: 'Artist 0', track: 'Track 0', originalTimestampSec: 0 }],
      between,
      0,
    );
    check('the fixture sits between the two cutoffs',
      NOW - spent.assigned[0].timestampSec > REPEATABLE_HANDOFF_WINDOW_SECONDS
        && NOW - spent.assigned[0].timestampSec <= REPEATABLE_WINDOW_SECONDS,
      { age: NOW - spent.assigned[0].timestampSec });
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, sent_at, created_at)
       VALUES (?, ?, 0, 0, 1, 'abandoned', ?, ?, ?)`,
      [randomId(), h.jobId, JSON.stringify(spent.assigned), between, between],
    );
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    check('the resume repeats it verbatim',
      sent[0].timestampSec === spent.assigned[0].timestampSec,
      { got: sent[0].timestampSec, want: spent.assigned[0].timestampSec });
  }

  console.log('\n-- a settled batch row does not keep the names it sent (#159) --');
  {
    const h = await harness({ total: 100, originalDaysAgo: 4000, nameLength: 40 });
    await runTick(h.env, NOW);
    const rows = await h.sql.all<any>(
      "SELECT assigned_timestamps, outcomes FROM batches WHERE job_id = ? AND state = 'settled'", [h.jobId],
    );
    const bytes = rows.map((r) => r.assigned_timestamps.length + r.outcomes.length);
    check('both batches settled', rows.length === 2, rows.length);
    // A 50-play batch with these names took ~12 KB before.
    check('a settled 50-play row with long names is a fraction of its old size',
      bytes.every((b) => b < 5000), bytes);
    check('no name survives on an entry Last.fm answered',
      rows.every((r) => !/Artist|Track|Album/.test(r.assigned_timestamps)), rows[0].assigned_timestamps.slice(0, 200));
    const perPlay = bytes.reduce((a, b) => a + b, 0) / 100;
    const worstCase = perPlay * MAX_TRACKS_PER_JOB * 50;
    check('a full house of maximum jobs stays well inside the main database',
      worstCase < 250_000_000, Math.round(worstCase));
    const kept = JSON.parse(rows[0].assigned_timestamps);
    check('each entry still names its index and second',
      kept.length === 50 && kept.every((a: any) => Number.isInteger(a.index) && a.timestampSec > 0), kept[0]);
  }

  console.log('\n-- an entry left unknown keeps its name, and still repeats its second --');
  {
    const h = await harness({ total: 50, originalDaysAgo: 4000, script: [{ kind: 'truncate', entries: 10 }] });
    await runTick(h.env, NOW);
    const first = await h.sql.first<any>(
      "SELECT assigned_timestamps FROM batches WHERE job_id = ? AND state = 'settled' ORDER BY created_at, start_index",
      [h.jobId],
    );
    const kept = JSON.parse(first.assigned_timestamps);
    check('answered entries are compact and unanswered ones keep their names',
      kept.slice(0, 10).every((a: any) => a.artist === undefined)
      && kept.slice(10).every((a: any) => a.artist === `Artist ${a.index}` && a.track === `Track ${a.index}`),
      kept.slice(8, 12));
    const resent = h.fake.sent.slice(1).flatMap((s) => s.entries).find((e) => e.track === 'Track 10');
    check('the unanswered entry went out again', !!resent);
    check('under the second it first rode on',
      resent?.timestampSec === h.fake.sent[0].entries[10].timestampSec,
      { got: resent?.timestampSec, want: h.fake.sent[0].entries[10].timestampSec });
    const job = await h.job();
    check('and the job finishes without a duplicate second',
      job.state === 'completed'
      && new Set(h.fake.sent.flatMap((s) => s.entries.map((e) => `${e.track}@${e.timestampSec}`))).size
        === h.fake.sent.flatMap((s) => s.entries).length - 40,
      { state: job.state, sent: h.fake.sent.map((s) => s.entries.length) });
  }

  console.log('\n-- a reconciled batch is compacted the same way --');
  {
    const h = await harness({ total: 50, originalDaysAgo: 4000,     script: [{ kind: 'throw', message: 'Network request failed' }] });
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    // Last.fm stored the first 30 only.
    h.fake.recent = sent.slice(0, 30).map((e) => ({
      artist: e.artist, track: e.track, timestampSec: e.timestampSec,
    }));
    await h.sql.run(
      "UPDATE jobs SET state = 'active', locked_until = 0, next_eligible_at = 0 WHERE id = ?", [h.jobId],
    );
    await runTick(h.env, NOW + RECONCILE_GRACE_SECONDS + 600);
    const row = await h.sql.first<any>(
      "SELECT state, assigned_timestamps FROM batches WHERE job_id = ? AND state = 'reconciled'", [h.jobId],
    );
    check('the batch was reconciled', !!row, await h.sql.all('SELECT state FROM batches'));
    const kept = row ? JSON.parse(row.assigned_timestamps) : [];
    check('recovered entries drop their names; the rest keep them',
      kept.length === 50
      && kept.slice(0, 30).every((a: any) => a.artist === undefined)
      && kept.slice(30).every((a: any) => a.artist === `Artist ${a.index}`),
      kept.slice(28, 32));
    const resent = h.fake.sent.slice(1).flatMap((s) => s.entries).find((e) => e.track === 'Track 30');
    check('an entry that never landed repeats its second after the reconcile',
      resent?.timestampSec === sent[30].timestampSec, { got: resent?.timestampSec, want: sent[30].timestampSec });
  }

  console.log('\n-- a compact row whose outcomes are unreadable cannot be repeated --');
  {
    // Nameless entries cannot be checked against the track they would land on.
    const h = await harness({ total: 50, originalDaysAgo: 4000 });
    const kept = [{ index: 0, timestampSec: NOW - 3600 }];
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, outcomes, sent_at, settled_at, created_at)
       VALUES (?, ?, 0, 0, 1, 'settled', ?, ?, ?, ?, ?)`,
      [randomId(), h.jobId, JSON.stringify(kept), '{not json', NOW - 3600, NOW - 3600, NOW - 3600],
    );
    const { repeatable, stale } = await unresolvedSeconds(
      h.env.sql, h.jobId, NOW, REPEATABLE_WINDOW_SECONDS,
    );
    check('the nameless entry is reported stale, not repeatable',
      stale.has(0) && !repeatable.has(0), { stale: [...stale], repeatable: [...repeatable.keys()] });
    await runTick(h.env, NOW);
    const sent = h.fake.sent[0].entries;
    check('the entry takes a fresh second rather than a wrong pin',
      sent[0].timestampSec !== NOW - 3600, sent[0].timestampSec);
  }

  console.log('\n-- control switches --');
  {
    const h = await harness({ total: 50 });
    await h.sql.run("UPDATE control SET paused = 1, paused_reason = 'maintenance' WHERE id = 1");
    const report = await runTick(h.env, NOW);
    check('a paused worker sends nothing', h.fake.sent.length === 0);
    check('and says why', /maintenance/.test(report.skipped || ''), report.skipped);
  }

  console.log('\n-- leases --');
  {
    const h = await harness({ total: 50 });
    await h.sql.run('UPDATE jobs SET locked_until = ? WHERE id = ?', [NOW + 300, h.jobId]);
    const report = await runTick(h.env, NOW);
    check('a job held by another tick is skipped', report.jobsRun === 0, report);
    check('and nothing is sent for it', h.fake.sent.length === 0);
  }
  {
    const h = await harness({ total: 50 });
    const before = await h.job();
    await runTick(h.env, NOW);
    const after = await h.job();
    check('acquiring bumps the fencing token', after.generation > before.generation,
      { before: before.generation, after: after.generation });
    check('the lease is released when the tick finishes', after.locked_until === 0);
  }

  console.log('\n-- missing chunk --');
  {
    const h = await harness({ total: 50 });
    await h.sql.run('DELETE FROM chunks WHERE job_id = ?', [h.jobId]);
    await runTick(h.env, NOW);
    const job = await h.job();
    check('a job whose data vanished is parked, not spun on',
      job.state === 'needs_attention', job.state);
    check('nothing is sent', h.fake.sent.length === 0);
  }

  console.log('\n-- recent listens keep their real timestamps --');
  {
    const h = await harness({ total: 50, originalDaysAgo: 2 });
    await runTick(h.env, NOW);
    const stamps = h.fake.sent[0].entries.map((e) => e.timestampSec);
    check('at least one keeps the true listen time',
      stamps.includes(NOW - 2 * 86400), stamps.slice(0, 3));
    check('the rest are still unique', new Set(stamps).size === stamps.length);
  }

  console.log('\n-- fairness --');
  {
    const h = await harness({ total: 1000 });
    const cred = await encryptCredential('sk-two', SECRET, 'job-two');
    await h.sql.run(
      `INSERT INTO jobs (id, username, state, algorithm_version, total_tracks,
         session_key_ct, session_key_iv, created_at, updated_at, credential_expires_at, last_run_at)
       VALUES ('job-two', 'other', 'active', ?, 1000, ?, ?, ?, ?, ?, 0)`,
      [ALGORITHM_VERSION, cred.ciphertext, cred.iv, NOW, NOW, NOW + 60 * 86400],
    );
    const raw = trackLines(1000, NOW - 400 * 86400);
    const compressed = await gzip(raw);
    const buf = compressed.buffer.slice(
      compressed.byteOffset, compressed.byteOffset + compressed.byteLength,
    ) as ArrayBuffer;
    await uploadChunk(h.env.sql, h.env.blobs, {
      jobId: 'job-two',
      chunkIndex: 0,
      startIndex: 0,
      digest: await sha256Hex(compressed),
      entryCount: 1000,
      compressed: buf,
    }, NOW);

    /*
      Two jobs of four batches each don't fit one invocation's queries (#211),
      so the one behind waits a tick, keeping its place at the front.
    */
    await runTick(h.env, NOW);
    const first = h.fake.sent.map((s) => s.sessionKey);
    check('one job takes a whole slice in one tick',
      first.length === MAX_BATCHES_PER_JOB_PER_TICK && new Set(first).size === 1, first);
    await runTick(h.env, NOW + TICK_INTERVAL_SECONDS);
    const keys = new Set(h.fake.sent.map((s) => s.sessionKey));
    check('a long job does not starve the one behind it', keys.size === 2, [...keys]);
    check('each got an equal slice',
      h.fake.sent.filter((s) => s.sessionKey === 'sk-abc').length
        === h.fake.sent.filter((s) => s.sessionKey === 'sk-two').length);
    check('and neither exceeded its per-tick budget',
      h.fake.sent.filter((s) => s.sessionKey === 'sk-abc').length
        === MAX_BATCHES_PER_JOB_PER_TICK, h.fake.sent.length);
  }

  console.log('\n-- a truncated response is not evidence of acceptance --');
  {
    // Last.fm returns HTTP 200 with only 10 of 50 entries. The parser fills
    // the gap with "accepted" so an interactive client does not report false
    // failures — but the worker advances a durable cursor, so believing it
    // would mark 40 never-stored tracks as scrobbled and skip them forever.
    const h = await harness({ total: 50, script: [{ kind: 'truncate', entries: 10 }] });
    await runTick(h.env, NOW);
    check('the first batch commits only what was observed',
      h.fake.sent.length === 2, h.fake.sent.length);
    const resent = h.fake.sent[1].entries;
    check('the unobserved entries are sent again rather than skipped',
      resent.length === 40, resent.length);
    check('and they resume exactly where observation stopped',
      resent[0].track === 'Track 10', resent[0].track);
    const job = await h.job();
    check('every track ends up accounted for', job.cursor === 50, job.cursor);
    check('and none is double-counted',
      job.scrobbled_count === 50, job.scrobbled_count);
  }

  console.log('\n-- a rejected timestamp is our bug, not a dropped track --');
  {
    // Codes 3 and 4 mean our own assignment is wrong. Recording them as
    // permanent failures would let a broken clock silently discard an entire
    // import while reporting it finished.
    const h = await harness({
      total: 100,
      script: [{ kind: 'ignore', from: 0, code: 3, message: 'Timestamp too old' }],
    });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('nothing is discarded', job.cursor === 0, job.cursor);
    check('nothing is counted as failed', job.failed_count === 0, job.failed_count);
    check('no track is written off permanently',
      (await h.sql.all<any>('SELECT * FROM failures WHERE job_id = ?', [h.jobId])).length === 0);
    check('the job is parked for a human',
      job.state === 'needs_attention', job.state);
    check('it does not keep resending', h.fake.sent.length === 1, h.fake.sent.length);
    const audits = await h.sql.all<any>(
      "SELECT * FROM audit WHERE job_id = ? AND event = 'timestamp_rejected'", [h.jobId],
    );
    check('and the bug is surfaced in the audit log', audits.length === 1, audits.length);
  }

  console.log('\n-- an unrecognised ignore code is not terminal --');
  {
    const h = await harness({
      total: 100,
      script: [{ kind: 'ignore', from: 20, code: 99, message: 'Something new' }],
    });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('nothing is written off on a code we do not understand',
      job.failed_count === 0, job.failed_count);
    check('the unknown entries are retried rather than skipped',
      h.fake.sent[1] && h.fake.sent[1].entries[0].track === 'Track 20',
      h.fake.sent[1] && h.fake.sent[1].entries[0].track);
  }

  console.log('\n-- outcomes and the cursor commit together --');
  {
    // The worst bug this file guards: a batch marked settled while the cursor
    // still points at its first entry is invisible to reconciliation (which
    // only looks at `sending`), so every later tick re-sends all 50.
    const h = await harness({ total: 50 });
    const realBatch = h.env.sql.batch.bind(h.env.sql);
    let failNext = true;
    (h.env.sql as any).batch = async (statements: any[]) => {
      // Fail the commit that carries the cursor, i.e. the one after the send.
      if (failNext && statements.some((s) => String(s.query).includes("state = ?"))) {
        failNext = false;
        throw new Error('D1 write quota exceeded');
      }
      return realBatch(statements);
    };
    await runTick(h.env, NOW);
    (h.env.sql as any).batch = realBatch;

    const batches = await h.sql.all<any>('SELECT * FROM batches WHERE job_id = ?', [h.jobId]);
    const job = await h.job();
    check('the batch is left reconcilable rather than settled',
      batches.every((b) => b.state === 'sending'), batches.map((b) => b.state));
    check('the cursor did not move', job.cursor === 0, job.cursor);

    // The next tick must reconcile, not blindly resend.
    h.fake.recent = h.fake.sent[0].entries.map((e) => ({
      artist: e.artist, track: e.track, timestampSec: e.timestampSec,
    }));
    const before = h.fake.sent.length;
    await runTick(h.env, NOW + RECONCILE_GRACE_SECONDS + 600);
    check('the recovered batch is not sent again',
      h.fake.sent.length === before, h.fake.sent.length - before);
    check('and the cursor catches up from reconciliation',
      (await h.job()).cursor === 50, (await h.job()).cursor);
  }

  console.log('\n-- reconciliation never rewinds the cursor --');
  {
    // A batch stuck in `sending` can be reconciled long after later batches
    // moved the cursor past it. Writing `start_index + advance` there would
    // rewind it and re-send everything in between.
    const h = await harness({ total: 200 });
    await runTick(h.env, NOW);
    const job = await h.job();
    check('the job made progress first', job.cursor === 200, job.cursor);

    // Re-arm the first batch as if its outcome had never been recorded.
    const first = await h.sql.first<any>(
      'SELECT * FROM batches WHERE job_id = ? ORDER BY start_index ASC', [h.jobId],
    );
    // Completion deleted the credential; reconcile needs one to read the library.
    const cred = await encryptCredential('sk-abc', SECRET, h.jobId);
    await h.sql.run(
      `UPDATE jobs SET state = 'active', cursor = 200, locked_until = 0, next_eligible_at = 0,
              live_username = 'listener', session_key_ct = ?, session_key_iv = ?, completed_at = NULL
        WHERE id = ?`,
      [cred.ciphertext, cred.iv, h.jobId],
    );
    // The settled row is compact (answered entries lost their names), so a
    // `sending` row needs the full names back or reconcile cannot match anything.
    const full = h.fake.sent[0].entries.map((e, i) => ({
      index: first.start_index + i, timestampSec: e.timestampSec, artist: e.artist, track: e.track,
    }));
    check('the first batch sent entries to rebuild from',
      full.length === first.entry_count && full.length > 0, [full.length, first.entry_count]);
    await h.sql.run(
      "UPDATE batches SET state = 'sending', outcomes = NULL, assigned_timestamps = ? WHERE id = ?",
      [JSON.stringify(full), first.id],
    );
    h.fake.recent = full.map((a) => ({ artist: a.artist, track: a.track, timestampSec: a.timestampSec }));

    await runTick(h.env, NOW + RECONCILE_GRACE_SECONDS + 600);
    const rebuilt = await h.sql.first<any>('SELECT state FROM batches WHERE id = ?', [first.id]);
    check('reconciliation genuinely ran on the re-armed batch',
      rebuilt?.state === 'reconciled', rebuilt?.state);
    const after = await h.job();
    check('the cursor is not rewound', after.cursor >= 200, after.cursor);
    check('and the count does not exceed the track total',
      after.scrobbled_count <= after.total_tracks,
      [after.scrobbled_count, after.total_tracks]);
  }

  console.log('\n-- reconciliation waits for Last.fm to catch up --');
  {
    const h = await harness({ total: 50 });
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
         assigned_timestamps, sent_at, created_at)
       VALUES ('b-fresh', ?, 1, 0, 50, 'sending', '[]', ?, ?)`,
      [h.jobId, NOW, NOW],
    );
    await runTick(h.env, NOW + 5);
    check('a batch sent seconds ago is not reconciled yet',
      h.fake.recentCalls === 0, h.fake.recentCalls);
  }

  console.log('\n-- reconciliation matches artist as well as track --');
  {
    // Two different artists routinely share a track name, and the user's own
    // listening lands in the same window. Matching on track alone marks a
    // genuinely unsent track as accepted and skips it forever.
    const assigned = [
      { artist: 'Artist A', track: 'Intro', index: 0, timestampSec: 100, preservedOriginal: false },
    ];
    const outcomes = matchOutcomes(assigned as any, [
      { artist: 'Artist B', track: 'Intro', timestampSec: 100 },
    ]);
    check('a same-timestamp, same-title, different-artist scrobble is not a match',
      outcomes[0].s === 'unknown', outcomes[0]);
    const rewritten = matchOutcomes(assigned as any, [
      { artist: 'artist  a', track: 'INTRO', timestampSec: 100 },
    ]);
    check('but Last.fm rewriting case and spacing still matches',
      rewritten[0].s === 'accepted', rewritten[0]);
  }

  console.log('\n-- one stored scrobble cannot satisfy two entries --');
  {
    const assigned = [
      { artist: 'A', track: 'T', index: 0, timestampSec: 100, preservedOriginal: true },
      { artist: 'A', track: 'T', index: 1, timestampSec: 100, preservedOriginal: true },
    ];
    const outcomes = matchOutcomes(assigned as any, [
      { artist: 'A', track: 'T', timestampSec: 100 },
    ]);
    check('the first entry matches', outcomes[0].s === 'accepted', outcomes[0]);
    check('the second stays unknown rather than claiming the same scrobble',
      outcomes[1].s === 'unknown', outcomes[1]);
  }

  console.log('\n-- a cancelled job stops immediately --');
  {
    // Cancelling does not bump the generation, so fencing alone does not see
    // it. Without an explicit check the tick keeps scrobbling for three more
    // batches after the user pressed stop.
    const h = await harness({ total: 1000 });
    const realSend = h.fake.scrobbleBatch.bind(h.fake);
    (h.fake as any).scrobbleBatch = async (e: ScrobbleEntry[], k: string) => {
      const out = await realSend(e, k);
      await h.sql.run("UPDATE jobs SET state = 'cancelled' WHERE id = ?", [h.jobId]);
      return out;
    };
    await runTick(h.env, NOW);
    check('only the in-flight batch was sent', h.fake.sent.length === 1, h.fake.sent.length);
    const job = await h.job();
    check('and the cancellation was not overwritten',
      job.state === 'cancelled', job.state);
  }

  console.log('\n-- an unexpected throw does not wedge the job --');
  {
    const h = await harness({ total: 100 });
    (h.env.blobs as any).get = async () => { throw new Error('R2 exploded'); };
    const report = await runTick(h.env, NOW);
    check('the tick survives', report.errors.length === 1, report.errors);
    const job = await h.job();
    check('the lease is released', job.locked_until === 0, job.locked_until);
    check('the failure is counted', job.consecutive_failures === 1, job.consecutive_failures);
    check('and it backs off instead of retrying immediately',
      job.next_eligible_at > NOW, job.next_eligible_at);
  }

  console.log('\n-- recorded failures are capped --');
  {
    const h = await harness({
      total: 100,
      script: [{ kind: 'ignore', from: 0, code: 1, message: 'Artist ignored' }],
      job: { failed_count: MAX_RECORDED_FAILURES_PER_JOB },
    });
    await runTick(h.env, NOW);
    const rows = await h.sql.all<any>('SELECT * FROM failures WHERE job_id = ?', [h.jobId]);
    check('no detail rows are written past the cap', rows.length === 0, rows.length);
    const job = await h.job();
    check('but the count is still exact',
      job.failed_count === MAX_RECORDED_FAILURES_PER_JOB + 50, job.failed_count);
  }

  console.log('\n-- a lapsed export claim is reverted, not stranded --');
  {
    /*
      `exporting` is deliberately neither schedulable nor resumable. A client
      that closed its tab midway through a take-back would therefore park the
      job forever, so the sweep reverts a claim whose deadline has passed —
      and reverts it to the state it was claimed from, because sending a
      `needs_attention` job to `paused` would quietly clear something the user
      still has to act on.
    */
    const h = await harness({ total: 10 });
    await h.sql.run(
      `UPDATE jobs SET state = 'exporting', export_claim = 'abandoned-claim',
          export_prev_state = 'needs_attention', locked_until = ? WHERE id = ?`,
      [NOW - 1, h.jobId],
    );
    await runTick(h.env, NOW);
    const job = await h.job();
    check('reverted to the state it was claimed from',
      job.state === 'needs_attention', job.state);
    check('the claim is cleared', job.export_claim === null, job.export_claim);
    check('and so is its deadline', job.locked_until === 0, job.locked_until);
    const logged = await h.sql.first<{ detail: string }>(
      "SELECT detail FROM audit WHERE event = 'export_claim_expired'",
    );
    check('the audit counts jobs, not the rows the inactivity trigger also wrote',
      JSON.parse(logged?.detail ?? '{}').jobs === 1, logged);

    // A take-back of a dormant job that is abandoned leaves it dormant, with
    // no key and no slot, rather than resurrecting it as a keyless `paused`.
    const dormant = await harness({ total: 10 });
    await dormant.sql.run(
      `UPDATE jobs SET state = 'exporting', export_claim = 'abandoned-claim',
          export_prev_state = 'dormant', locked_until = ? WHERE id = ?`,
      [NOW - 1, dormant.jobId],
    );
    await runTick(dormant.env, NOW);
    check('a claim taken from dormant reverts to dormant',
      (await dormant.job()).state === 'dormant', (await dormant.job()).state);

    // A claim that has not lapsed is left alone: the take-back is still going.
    const live = await harness({ total: 10 });
    await live.sql.run(
      `UPDATE jobs SET state = 'exporting', export_claim = 'live-claim',
          export_prev_state = 'paused', locked_until = ? WHERE id = ?`,
      [NOW + 300, live.jobId],
    );
    await runTick(live.env, NOW);
    check('a claim still inside its deadline is untouched',
      (await live.job()).state === 'exporting');
  }

  console.log('\n-- a parked job with a stale batch can still be drained --');
  {
    /*
      Drain selection used to require `paused`. A batch left `sending` while
      failure escalation moved the job to `needs_attention` could then never
      be reconciled, so the take-back's export sat at 409 `batch_in_flight`
      forever. Reconciling is read-only against Last.fm, so it is safe from
      any parked state.
    */
    const h = await harness({ total: 10 });
    await h.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, sent_at, created_at)
       VALUES (?, ?, (SELECT generation FROM jobs WHERE id = ?), 0, 2, 'sending', ?, ?, ?)`,
      [randomId(), h.jobId, h.jobId, JSON.stringify([]), NOW - 10_000, NOW - 10_000],
    );
    await h.sql.run(
      "UPDATE jobs SET state = 'needs_attention', locked_until = 0 WHERE id = ?",
      [h.jobId],
    );
    await runTick(h.env, NOW);
    const stillSending = await h.sql.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM batches WHERE job_id = ? AND state = 'sending'",
      [h.jobId],
    );
    check('the stale batch was settled', stillSending!.n === 0, stillSending!.n);
    check('and the job stayed parked where it was',
      (await h.job()).state === 'needs_attention');
  }

  console.log('\n-- a revoked credential during reconciliation parks for re-auth --');
  {
    /*
      A revoked key is not an inconclusive lookup. Every other reconciliation
      failure is transient — the batch stays in `sending`, nothing is sent on
      top of it, the next tick asks again — but a dead credential never
      answers, so that loop has no exit. Left as an ordinary failure the job
      would back off to `needs_attention`, which asks a maintainer to act when
      the person who can actually fix it is the user, and the reconnect flow
      would never be offered.
    */
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    h.fake.recentThrowsRevoked = true;
    const before = h.fake.sent.length;
    await runTick(h.env, NOW + 7200);
    const job = await h.job();
    check('the job asks the user to reconnect', job.state === 'needs_reauth', job.state);
    check('the dead credential is deleted', job.session_key_ct === null, job.session_key_ct);
    check('and the slot is released', job.live_username === null, job.live_username);
    check('nothing was sent under an unresolved batch',
      h.fake.sent.length === before, h.fake.sent.length - before);
    const batch = await h.sql.first<any>(
      "SELECT * FROM batches WHERE job_id = ? AND state = 'sending'", [h.jobId],
    );
    /*
      Kept in flight deliberately. The user is coming back with a new key, and
      the same window can be queried properly then — abandoning here would
      throw away a resolvable answer for no reason. The sweep that runs in this
      same tick must not undo that; see the drain tests below.
    */
    check('the unresolved batch is kept for the new key', !!batch, batch);
    const parked = await h.sql.first<any>(
      "SELECT COUNT(*) AS n FROM audit WHERE job_id = ? AND event = 'reauth_during_reconcile'",
      [h.jobId],
    );
    check('and it is recorded', parked!.n === 1, parked!.n);
  }

  console.log('\n-- a take-back is not blocked by a revoked credential --');
  {
    /*
      The counterpart, and the reason the parking above cannot simply wait.
      Export returns 409 while any batch is `sending`, and the drain only
      abandoned batches when the credential was *absent* — so a
      present-but-revoked one refused take-back forever, leaving cancel (which
      destroys the queue) as the user's only way out.

      Abandoning risks a duplicate and never a loss, which is the safe
      direction for a job the user has already asked to stop. That is the same
      trade the no-credential branch has always made — and it is why this runs
      through `drainJobOnDemand`, the take-back path, rather than the sweep.
    */
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    h.fake.recentThrowsRevoked = true;
    await h.sql.run(
      "UPDATE jobs SET state = 'paused', locked_until = 0 WHERE id = ?",
      [h.jobId],
    );
    await drainJobOnDemand(h.env, h.jobId, NOW + 7200);
    const stillSending = await h.sql.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM batches WHERE job_id = ? AND state = 'sending'",
      [h.jobId],
    );
    check('the batch no longer blocks the export', stillSending!.n === 0, stillSending!.n);
    check('and the job stayed paused where the user left it',
      (await h.job()).state === 'paused');
    const abandoned = await h.sql.first<any>(
      `SELECT COUNT(*) AS n FROM audit
        WHERE job_id = ? AND event = 'drain_abandoned_revoked_credential'`,
      [h.jobId],
    );
    check('and it is recorded', abandoned!.n === 1, abandoned!.n);
  }

  console.log('\n-- the sweep does not abandon a batch nobody asked to stop --');
  {
    /*
      Abandoning re-queues tracks whose fate is unknown, so it can duplicate a
      whole batch of plays. A `needs_reauth` job is not stopped — it is waiting
      for the user to reconnect and carry on — and the sweep drains it on the
      very tick that parks it. Left ungated, the fix above would hand fifty
      unresolved tracks straight back to the send loop.
    */
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    h.fake.recentThrowsRevoked = true;
    await runTick(h.env, NOW + 7200);
    const job = await h.job();
    check('the job is parked for re-auth', job.state === 'needs_reauth', job.state);
    const stillSending = await h.sql.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM batches WHERE job_id = ? AND state = 'sending'",
      [h.jobId],
    );
    /*
      Kept in flight deliberately. The user is coming back with a new key, and
      the same window can be queried properly then — abandoning here would
      throw away a resolvable answer and risk duplicating the batch.
    */
    check('the unresolved batch is kept for the new key', stillSending!.n === 1, stillSending!.n);
  }

  console.log('\n-- re-tagged plays stop at the day\'s budget --');
  {
    /*
      Last.fm keeps 750 a day and answers everything past that as accepted, so
      nothing in the reply can stop the job: the library count has to. The
      user's own 130 leave 570 of the 700 an import may use.
    */
    const today = utcDayStartSec(NOW);
    const h = await harness({ total: 1000 });
    h.fake.stored.set(today, 130);
    for (let tick = 0; tick < 4; tick += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runTick(h.env, NOW + tick * 300);
    }
    const sent = h.fake.sent.flatMap((s) => s.entries);
    check('it sends exactly what the day has room for', sent.length === 570, sent.length);
    check('leaving room for the user\'s own listening', h.fake.stored.get(today) === 700,
      h.fake.stored.get(today));
    check('every re-tagged second is on today, in the past',
      sent.every((e) => e.timestampSec >= today && e.timestampSec < NOW), sent.length);
    check('and unique', new Set(sent.map((e) => e.timestampSec)).size === sent.length);
    const job = await h.job();
    check('the cursor covers only what was sent', job.cursor === 570, job.cursor);
    check('the job stays active', job.state === 'active', job.state);
    check('it waits for the next UTC day',
      job.next_eligible_at === nextUtcDayStartSec(NOW) + DAY_RESUME_OFFSET_SECONDS, job.next_eligible_at);
    check('the user is told why', job.state_reason === DAY_FULL_REASON, job.state_reason);
    check('the wait is not a failure', job.consecutive_failures === 0, job.consecutive_failures);
    const reached = await h.sql.all<any>(
      "SELECT * FROM audit WHERE job_id = ? AND event = 'daily_budget_reached'", [h.jobId],
    );
    check('the stop is recorded', reached.length === 1, reached.length);

    const resumeAt = nextUtcDayStartSec(NOW) + DAY_RESUME_OFFSET_SECONDS;
    h.fake.sent = [];
    await runTick(h.env, resumeAt);
    const next = h.fake.sent.flatMap((s) => s.entries);
    check('it resumes on the new day', next.length === MAX_BATCHES_PER_JOB_PER_TICK * 50, next.length);
    check('with seconds on that day',
      next.every((e) => e.timestampSec >= nextUtcDayStartSec(NOW) && e.timestampSec < resumeAt));
    const resumed = await h.job();
    check('and stops saying it is waiting', resumed.state_reason === null, resumed.state_reason);
  }

  console.log('\n-- a real-dated play on a full day is failed, not sent --');
  {
    // One track: the harness gives every track the same date, and a repeated
    // second is only preserved once per batch, so more would mix in re-tags.
    const listenSec = NOW - 2 * 86400;
    const h = await harness({ total: 1, originalDaysAgo: 2 });
    h.fake.stored.set(utcDayStartSec(listenSec), 700);
    await runTick(h.env, NOW);
    check('nothing is sent to the full day', h.fake.sent.length === 0, h.fake.sent.length);
    const job = await h.job();
    check('the play is failed', job.failed_count === 1, job.failed_count);
    const rows = await h.sql.all<any>('SELECT * FROM failures WHERE job_id = ?', [h.jobId]);
    check('with a reason the user can read',
      rows.length === 1 && rows[0].track_index === 0 && rows[0].reason === DAY_FULL_FAILURE, rows);
    check('and the job moves past it', job.cursor === 1 && job.state === 'completed',
      { cursor: job.cursor, state: job.state });
    const inFlight = await h.sql.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM batches WHERE job_id = ? AND state = 'sending'", [h.jobId],
    );
    check('the unsent play leaves nothing for reconciliation', inFlight!.n === 0, inFlight!.n);
  }

  console.log('\n-- an unreadable day count sends nothing --');
  {
    const h = await harness({ total: 50 });
    h.fake.countThrows = true;
    await runTick(h.env, NOW);
    check('nothing is sent blind', h.fake.sent.length === 0, h.fake.sent.length);
    const job = await h.job();
    check('the attempt counts towards backoff', job.consecutive_failures === 1, job.consecutive_failures);
    check('nothing advances', job.cursor === 0, job.cursor);
    const unreadable = h.analytics.events.find((event) => event.event === 'scrobble_library_unreadable');
    check('the unreadable library is reported with its Last.fm error code only',
      unreadable?.properties.lastfm_error === '8' && unreadable?.properties.consecutive_failures === 1,
      unreadable);
  }

  console.log('\n-- a Last.fm read outage does not park the job at ten failures --');
  {
    const h = await harness({ total: 50, job: { consecutive_failures: MAX_CONSECUTIVE_FAILURES - 1 } });
    h.fake.countThrows = true;
    await runTick(h.env, NOW);
    const job = await h.job();
    check('the tenth failed read keeps it running', job.state === 'active', job.state);
    check('and it keeps backing off', job.next_eligible_at > NOW && job.consecutive_failures === MAX_CONSECUTIVE_FAILURES,
      { next: job.next_eligible_at, failures: job.consecutive_failures });
  }
  {
    const h = await harness({ total: 50, job: { consecutive_failures: LIBRARY_UNREADABLE_MAX_FAILURES - 1 } });
    h.fake.countThrows = true;
    await runTick(h.env, NOW);
    const job = await h.job();
    check('a read that stays down for days still needs a human', job.state === 'needs_attention', job.state);
  }

  console.log('\n-- reads refused for want of Pro: the day is budgeted from its own sends --');
  {
    const h = await harness({ total: 1000 });
    h.fake.readsRefused = true;
    for (let k = 0; k < 40; k += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runTick(h.env, NOW + k * TICK_INTERVAL_SECONDS);
    }
    const today = utcDayStartSec(NOW);
    const seconds = h.fake.sent.flatMap((s) => s.entries.map((e) => e.timestampSec));
    check('it sends rather than waiting for a read that never answers', seconds.length > 0, seconds.length);
    check(`and stops at ${BLIND_DAILY_TARGET} for the day`, seconds.length === BLIND_DAILY_TARGET, seconds.length);
    check('all of them on today', seconds.every((s) => utcDayStartSec(s) === today));
    const job = await h.job();
    check('then waits for tomorrow, as on a full day',
      job.state === 'active' && job.state_reason === DAY_FULL_REASON && job.consecutive_failures === 0,
      { state: job.state, reason: job.state_reason, failures: job.consecutive_failures });
    check('counting what it sent as scrobbled', job.scrobbled_count === BLIND_DAILY_TARGET, job.scrobbled_count);
  }

  console.log('\n-- reads refused for want of Pro: an unresolved batch is repeated, not duplicated --');
  {
    const h = await harness({
      total: 120,
      script: [{ kind: 'throw', message: 'Network request failed' }],
    });
    await runTick(h.env, NOW);
    const lost = h.fake.sent[0].entries;
    h.fake.readsRefused = true;
    await runTick(h.env, NOW + 7200);
    const batch = await h.sql.first<any>('SELECT state FROM batches WHERE job_id = ? ORDER BY sent_at ASC LIMIT 1', [h.jobId]);
    check('the batch no read can resolve is abandoned', batch.state === 'abandoned', batch.state);
    const resent = h.fake.sent[1]?.entries ?? [];
    check('its plays go out again under the seconds they were first sent with',
      resent.length >= lost.length && lost.every((e, i) => resent[i].track === e.track
        && resent[i].timestampSec === e.timestampSec),
      { lost: lost.slice(0, 2), resent: resent.slice(0, 2) });
    const job = await h.job();
    check('and the job carries on', job.state === 'active' || job.state === 'completed', job.state);
  }

  console.log('\n-- just after midnight it waits for room, not for tomorrow --');
  {
    // Sixty seconds into the day, every second below the present margin is
    // still yesterday's. Today has budget but no seconds yet.
    const midnight = nextUtcDayStartSec(NOW);
    const h = await harness({ total: 50 });
    await runTick(h.env, midnight + 60);
    check('nothing is sent onto yesterday', h.fake.sent.length === 0, h.fake.sent.length);
    const job = await h.job();
    check('it resumes later the same day',
      job.next_eligible_at === midnight + DAY_RESUME_OFFSET_SECONDS, job.next_eligible_at);
    check('and says so', job.state_reason === DAY_START_REASON, job.state_reason);
  }

  console.log('\n-- when a job next sends --');
  {
    const tick = TICK_INTERVAL_SECONDS;
    const due = { next_eligible_at: 0, locked_until: 0 };
    // NOW is itself a tick boundary; that tick has already happened.
    check('a due job sends at the next tick, not the one just gone',
      nextRunAt(due, NOW) === NOW + tick, nextRunAt(due, NOW));
    check('mid-interval it is still the next boundary',
      nextRunAt(due, NOW + 7) === NOW + tick, nextRunAt(due, NOW + 7));
    check('a job held back sends at the first tick after its wait',
      nextRunAt({ next_eligible_at: NOW + tick + 1, locked_until: 0 }, NOW) === NOW + 2 * tick);
    check('a wait ending exactly on a tick is picked up by that tick',
      nextRunAt({ next_eligible_at: NOW + 2 * tick, locked_until: 0 }, NOW) === NOW + 2 * tick);
    check('a job a tick is running right now is sending now',
      nextRunAt({ next_eligible_at: NOW + 60, locked_until: NOW + 120 }, NOW + 5) === NOW + 5);
  }

  console.log('\n-- the handoff reaper shares the tick\'s invocation (#211) --');
  {
    /*
      The reaper ran before the tick in the same invocation, one select plus
      two queries per expired handoff and no limit, and the tick took eight
      due jobs whatever they cost: the invocation went past D1's 50 queries.
    */
    const w = multiJobWorld();
    const jobs: Harness[] = [];
    for (let n = 0; n < 8; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      jobs.push(await harness({ total: 100, shared: w.shared, username: `busy${n}` }));
    }
    const pendingJobs: string[] = [];
    for (let n = 0; n < 30; n += 1) {
      const user = `abandoned${n}`;
      // A third were approved and have a pending job holding the user's key.
      const jobId = n % 3 === 0 ? `pending-${n}` : null;
      if (jobId) {
        pendingJobs.push(jobId);
        // eslint-disable-next-line no-await-in-loop
        await w.shared.sql.run(
          `INSERT INTO jobs (id, username, live_username, state, algorithm_version, total_tracks,
              session_key_ct, session_key_iv, created_at, updated_at, credential_expires_at)
           VALUES (?, ?, ?, 'pending', ?, 10, 'ct', 'iv', ?, ?, ?)`,
          [jobId, user, user, ALGORITHM_VERSION, NOW - 7200, NOW - 7200, NOW + 86400],
        );
      }
      // eslint-disable-next-line no-await-in-loop
      await w.shared.sql.run(
        `INSERT INTO handoffs (id, state, username, live_username, payload_digest, track_count,
            chunk_count, declared_bytes, algorithm_version, job_id, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, 'digest', 10, 1, 100, ?, ?, ?, ?, ?)`,
        [`h-${n}`, jobId ? 'pending_upload' : 'issued', user, user, ALGORITHM_VERSION, jobId,
          NOW - 7200, NOW - 7200, NOW - 1 - n],
      );
    }
    const open = async () => (await w.shared.sql.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM handoffs WHERE state NOT IN ('active', 'failed', 'reaped')",
    ))!.n;

    const first = await w.tick(NOW);
    check('the first tick fits the invocation, reaper included',
      withinLimit(first), { used: first.used, counted: first.report?.queries, error: first.error });
    check('it reaps some expired handoffs', (first.report?.reaped ?? 0) > 0 && (await open()) < 30,
      { reaped: first.report?.reaped, open: await open() });
    check('and still runs jobs', (first.report?.jobsRun ?? 0) > 0, first.report);

    const ticks: TickResult[] = [first];
    let t = NOW;
    const settled = async () => (await open()) === 0
      && (await Promise.all(jobs.map((j) => j.job()))).every((j) => j.state === 'completed');
    for (let i = 0; i < 100 && !(await settled()); i += 1) {
      t += TICK_INTERVAL_SECONDS;
      // eslint-disable-next-line no-await-in-loop
      ticks.push(await w.tick(t));
    }
    check('no tick exceeds the invocation', ticks.every(withinLimit), worstTick(ticks));
    check('jobs run in every tick that reaps',
      ticks.every((x) => (x.report?.reaped ?? 0) === 0 || (x.report?.jobsRun ?? 0) > 0),
      ticks.map((x) => [x.report?.reaped, x.report?.jobsRun]));
    check('every expired handoff is reaped, once',
      (await open()) === 0 && ticks.reduce((sum, x) => sum + (x.report?.reaped ?? 0), 0) === 30,
      { open: await open(), reaped: ticks.map((x) => x.report?.reaped) });
    check('within a few ticks', ticks.findIndex((x) => (x.report?.reaped ?? 0) === 0) <= 4,
      ticks.map((x) => x.report?.reaped));
    const handoffs = await w.shared.sql.all<{ state: string; failure_reason: string; live_username: string | null }>(
      'SELECT state, failure_reason, live_username FROM handoffs',
    );
    check('as failed, reaped, and no longer live',
      handoffs.every((x) => x.state === 'failed' && x.failure_reason === 'reaped' && x.live_username === null),
      handoffs.slice(0, 3));
    const pending = await w.shared.sql.all<{ state: string; session_key_ct: string | null }>(
      `SELECT state, session_key_ct FROM jobs WHERE id IN (${pendingJobs.map(() => '?').join(', ')})`,
      pendingJobs,
    );
    check('their pending jobs are cancelled and their keys deleted',
      pending.length === 10 && pending.every((j) => j.state === 'cancelled' && j.session_key_ct === null),
      pending);
    const done = await Promise.all(jobs.map((j) => j.job()));
    check('and every job finishes, each play sent once',
      done.every((j) => j.state === 'completed' && j.scrobbled_count === 100)
        && jobs.every((_, n) => w.shared.fake.sentPerUser.get(`busy${n}`) === 100),
      { done: done.map((j) => [j.state, j.scrobbled_count]), sent: Array.from(w.shared.fake.sentPerUser) });
  }

  console.log('\n-- whole batches of failures fit one invocation --');
  {
    /*
      A batch Last.fm refuses outright, and one whose real dates fall on a full
      day, each record fifty failure rows in the commit that settles them.
    */
    const w = multiJobWorld();
    w.shared.fake.script = Array.from({ length: 8 }, () => ({
      kind: 'ignore' as const, from: 0, code: 1, message: 'Artist ignored',
    }));
    const listenSec = NOW - 2 * 86400;
    const jobs: Harness[] = [];
    for (let n = 0; n < 8; n += 1) {
      const dayFull = n % 2 === 1;
      // eslint-disable-next-line no-await-in-loop
      jobs.push(await harness({
        total: 50,
        shared: w.shared,
        username: `fail${n}`,
        ...(dayFull ? { originalDaysAgo: 2, spacingSec: 1 } : {}),
      }));
      if (dayFull) {
        w.shared.fake.elsewhere.set(`fail${n}:${utcDayStartSec(listenSec)}`, LASTFM_DAILY_CAP);
      }
    }
    const states = () => Promise.all(jobs.map((j) => j.job()));
    const ticks: TickResult[] = [];
    let t = NOW;
    for (let i = 0; i < 40 && !(await states()).every((j) => j.state === 'completed'); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      ticks.push(await w.tick(t));
      t += TICK_INTERVAL_SECONDS;
    }
    check('no tick exceeds the invocation', ticks.every(withinLimit), worstTick(ticks));
    const final = await states();
    check('every play is recorded as failed',
      final.every((j) => j.state === 'completed' && j.failed_count === 50 && j.scrobbled_count === 0),
      final.map((j) => [j.state, j.failed_count]));
    const rows = await w.shared.sql.all<{ job_id: string; n: number }>(
      'SELECT job_id, COUNT(*) AS n FROM failures GROUP BY job_id',
    );
    check('with a failure row for each', rows.length === 8 && rows.every((r) => r.n === 50), rows);
  }

  console.log('\n-- reads refused for want of Pro: real dates over many days fit one invocation --');
  {
    /*
      Blind, each day's budget comes from this job's own sends. Read once per
      day, a batch of real dates spread over two weeks cost a query per day it
      touched, past what the tick sets aside for a batch.
    */
    const w = multiJobWorld();
    w.shared.fake.readsRefused = true;
    const jobs: Harness[] = [];
    for (let n = 0; n < 8; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      jobs.push(await harness({
        total: 100, shared: w.shared, username: `blind${n}`, originalDaysAgo: 12, spacingSec: 10_000,
      }));
    }
    const states = () => Promise.all(jobs.map((j) => j.job()));
    const ticks: TickResult[] = [];
    let t = NOW;
    for (let i = 0; i < 40 && !(await states()).every((j) => j.state === 'completed'); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      ticks.push(await w.tick(t));
      t += TICK_INTERVAL_SECONDS;
    }
    check('no tick exceeds the invocation', ticks.every(withinLimit), worstTick(ticks));
    const sent = w.shared.fake.sentPerUser.get('blind0') ?? 0;
    const final = await states();
    check('every job finishes, its plays keeping their real dates',
      final.every((j) => j.state === 'completed' && j.scrobbled_count === 100) && sent === 100,
      { final: final.map((j) => [j.state, j.scrobbled_count]), sent });
  }

  console.log('\n-- draining parked jobs shares the invocation without starving anyone --');
  {
    const w = multiJobWorld();
    const active: Harness[] = [];
    const parked: Harness[] = [];
    for (let n = 0; n < 8; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      active.push(await harness({ total: 100, shared: w.shared, username: `active${n}` }));
      const user = `parked${n}`;
      // eslint-disable-next-line no-await-in-loop
      const p = await harness({
        total: 20, shared: w.shared, username: user, job: { state: 'paused' },
      });
      parked.push(p);
      const lib = w.shared.fake.library(user);
      // Three batches whose responses were lost, all of which Last.fm stored.
      for (let b = 0; b < 3; b += 1) {
        const assigned = Array.from({ length: 5 }, (_, k) => {
          const index = b * 5 + k;
          return {
            artist: `Artist ${index}`,
            track: `Track ${index}`,
            album: 'An Album',
            index,
            timestampSec: NOW - 20_000 + index,
            preservedOriginal: false,
          };
        });
        assigned.forEach((a) => lib.push({ artist: a.artist, track: a.track, timestampSec: a.timestampSec }));
        // eslint-disable-next-line no-await-in-loop
        await w.shared.sql.run(
          `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
              assigned_timestamps, sent_at, created_at)
           VALUES (?, ?, (SELECT generation FROM jobs WHERE id = ?), ?, 5, 'sending', ?, ?, ?)`,
          [randomId(), p.jobId, p.jobId, b * 5, JSON.stringify(assigned), NOW - 10_000, NOW - 10_000],
        );
      }
    }
    // A job the sweep can never settle: it has no credential, so it is drainable every tick.
    const stuck = await harness({
      total: 10,
      shared: w.shared,
      username: 'stuck',
      job: {
        state: 'needs_reauth', session_key_ct: null, session_key_iv: null, live_username: null,
      },
    });
    await w.shared.sql.run(
      `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
          assigned_timestamps, sent_at, created_at)
       VALUES (?, ?, 0, 0, 1, 'sending', ?, ?, ?)`,
      [randomId(), stuck.jobId, JSON.stringify([{
        artist: 'Artist 0', track: 'Track 0', index: 0, timestampSec: NOW - 20_000,
      }]), NOW - 10_000, NOW - 10_000],
    );

    const sending = async (x: Harness) => (await w.shared.sql.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM batches WHERE job_id = ? AND state = 'sending'", [x.jobId],
    ))!.n;
    const settled = async () => (await Promise.all(active.map((j) => j.job())))
      .every((j) => j.state === 'completed')
      && (await Promise.all(parked.map(sending))).every((n) => n === 0);
    const ticks: TickResult[] = [];
    let t = NOW;
    for (let i = 0; i < 150 && !(await settled()); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      ticks.push(await w.tick(t));
      t += TICK_INTERVAL_SECONDS;
    }
    check('no tick exceeds the invocation', ticks.every(withinLimit), worstTick(ticks));
    const done = await Promise.all(active.map((j) => j.job()));
    check('every active job still finishes',
      done.every((j) => j.state === 'completed' && j.scrobbled_count === 100),
      done.map((j) => [j.state, j.scrobbled_count]));
    const drained = await Promise.all(parked.map(async (p) => ({ job: await p.job(), sending: await sending(p) })));
    check('every parked job is drained, and stays parked',
      drained.every((d) => d.sending === 0 && d.job.cursor === 15 && d.job.scrobbled_count === 15
        && d.job.state === 'paused'),
      drained.map((d) => [d.sending, d.job.cursor, d.job.scrobbled_count, d.job.state]));
    check('nothing is sent while draining',
      parked.every((_, n) => !w.shared.fake.sentPerUser.has(`parked${n}`)), Array.from(w.shared.fake.sentPerUser));
  }

  console.log('\n-- a take-back drains its own job however many others are waiting (#212) --');
  {
    /*
      The on-demand drain only looked among the eight least recently updated
      drainable jobs. Dormant ones are never swept, so they collect there.
    */
    const w = multiJobWorld();
    const parked: Harness[] = [];
    for (let n = 0; n < 9; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      const p = await harness({
        total: 10,
        shared: w.shared,
        username: `dormant${n}`,
        job: {
          state: 'dormant',
          session_key_ct: null,
          session_key_iv: null,
          live_username: null,
          updated_at: NOW - 1000 + n,
        },
      });
      parked.push(p);
      // eslint-disable-next-line no-await-in-loop
      await w.shared.sql.run(
        `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
            assigned_timestamps, sent_at, created_at)
         VALUES (?, ?, 0, 0, 1, 'sending', ?, ?, ?)`,
        [randomId(), p.jobId, JSON.stringify([{
          artist: 'Artist 0', track: 'Track 0', index: 0, timestampSec: NOW - 20_000,
        }]), NOW - 10_000, NOW - 10_000],
      );
    }
    const stateOf = async (x: Harness) => (await w.shared.sql.first<{ state: string }>(
      'SELECT state FROM batches WHERE job_id = ?', [x.jobId],
    ))!.state;
    await drainJobOnDemand(w.env, parked[8].jobId, NOW);
    check('the requested job is drained', (await stateOf(parked[8])) === 'abandoned', await stateOf(parked[8]));
    check('and no other', (await Promise.all(parked.slice(0, 8).map(stateOf))).every((s) => s === 'sending'));
    check('it stays where it was', (await parked[8].job()).state === 'dormant');
  }

  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
