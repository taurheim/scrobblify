/**
 * Store tests. These run the real schema against SQLite via `node:sqlite`, so
 * the SQL itself is exercised rather than a mock of it.
 *
 * Node built-ins are fine here: this file is a test, never bundled into the
 * worker.
 */
import { DatabaseSync } from 'node:sqlite';
import { schemaSql } from './schema';
import {
  Sql,
  SqlResult,
  acquireJob,
  fencedJobUpdate,
  renewLease,
  releaseJob,
  selectDueJobs,
  readControl,
  canRun,
  tripBreaker,
  haltGlobally,
  countCommittedSlots,
  reserveSlot,
  transitionHandoff,
  FencedError,
  admissionRoom,
  BLOB_STORAGE_BUDGET_BYTES,
  RETAINED_PLAYS_BUDGET,
} from '../src/store';
import { MAX_JOB_COMPRESSED_BYTES } from '../src/chunks';


class NodeSql implements Sql {
  constructor(private db: DatabaseSync) {}

  async all<T>(query: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(query).all(...(params as any[])) as T[];
  }

  async first<T>(query: string, params: unknown[] = []): Promise<T | null> {
    const row = this.db.prepare(query).get(...(params as any[]));
    return (row ?? null) as T | null;
  }

  async run(query: string, params: unknown[] = []): Promise<SqlResult> {
    const r = this.db.prepare(query).run(...(params as any[]));
    return { changes: Number(r.changes) };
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

const NOW = 1_800_000_000;

async function insertJob(sql: Sql, id: string, over: Record<string, any> = {}) {
  const row = {
    username: `user_${id}`,
    live_username: `user_${id}`,
    state: 'active',
    total_tracks: 1000,
    next_eligible_at: 0,
    last_run_at: 0,
    locked_until: 0,
    ...over,
  };
  await sql.run(
    `INSERT INTO jobs (
       id, username, live_username, state, generation, locked_until,
       algorithm_version, total_tracks, cursor, last_run_at, next_eligible_at,
       created_at, updated_at, credential_expires_at
     ) VALUES (?, ?, ?, ?, 0, ?, 1, ?, 0, ?, ?, ?, ?, ?)`,
    [
      id, row.username, row.live_username, row.state, row.locked_until,
      row.total_tracks, row.last_run_at, row.next_eligible_at,
      NOW, NOW, NOW + 60 * 86400,
    ],
  );
}

/**
 * The blob database's budget: 50 jobs of at most `MAX_JOB_COMPRESSED_BYTES`
 * (8 MB) each, against D1's 500 MB.
 */
const STORAGE_BUDGET = 400_000_000;
const JOB_MAX_BYTES = 8_000_000;

/** The main database's batch-row budget, in plays (#215). */
const PLAYS_BUDGET = 3_000_000;

/** A chunk row holding `bytes` of a job's upload. Only the accounting reads it. */
async function insertChunk(sql: Sql, jobId: string, chunkIndex: number, bytes: number) {
  await sql.run(
    `INSERT INTO chunks (job_id, chunk_index, r2_key, start_index, end_index, entry_count,
        digest, compressed_bytes, uncompressed_bytes, verified, created_at)
     VALUES (?, ?, ?, ?, ?, 1000, 'd', ?, ?, 1, ?)`,
    [jobId, chunkIndex, `jobs/${jobId}/chunks/${chunkIndex}`, chunkIndex * 1000, (chunkIndex + 1) * 1000,
      bytes, bytes * 4, NOW],
  );
}

/** Jobs that keep their upload without holding a slot, until `bytes` are stored. */
async function retain(sql: Sql, prefix: string, bytes: number, state = 'dormant') {
  for (let n = 0; bytes > 0; n += 1) {
    const size = Math.min(bytes, JOB_MAX_BYTES);
    // eslint-disable-next-line no-await-in-loop
    await insertJob(sql, `${prefix}${n}`, { state, live_username: null });
    // eslint-disable-next-line no-await-in-loop
    await insertChunk(sql, `${prefix}${n}`, 0, size);
    bytes -= size; // eslint-disable-line no-param-reassign
  }
}

/**
 * Dormant jobs of `perJob` plays, small and well compressed (100 KB each), with
 * every play sent: a settled batch row per 50, as the scheduler leaves them.
 */
async function retainPlays(sql: Sql, prefix: string, plays: number, perJob = 40_000) {
  for (let n = 0; plays > 0; n += 1) {
    const total = Math.min(plays, perJob);
    const id = `${prefix}${n}`;
    // eslint-disable-next-line no-await-in-loop
    await insertJob(sql, id, { state: 'dormant', live_username: null, total_tracks: total });
    // eslint-disable-next-line no-await-in-loop
    await insertChunk(sql, id, 0, 100_000);
    for (let start = 0; start < total; start += 50) {
      // eslint-disable-next-line no-await-in-loop
      await sql.run(
        `INSERT INTO batches (id, job_id, generation, start_index, entry_count, state,
            assigned_timestamps, created_at)
         VALUES (?, ?, 1, ?, 50, 'settled', '[]', ?)`,
        [`${id}-b${start}`, id, start, NOW],
      );
    }
    plays -= total; // eslint-disable-line no-param-reassign
  }
}

/**
 * A view of `sql` that holds every handoff insert until `count` of them have
 * arrived, so each reservation has done all its reads first: the interleaving
 * that let two accounts take the last slot when the count was read before the
 * insert (#199).
 */
function insertBarrier(sql: Sql, count = 2): { db: Sql; arrived: () => number } {
  let arrived = 0;
  let release: () => void = () => {};
  const all = new Promise<void>((resolve) => { release = resolve; });
  return {
    arrived: () => arrived,
    db: {
      all: (q, p) => sql.all(q, p),
      first: (q, p) => sql.first(q, p),
      batch: (st) => sql.batch(st),
      run: async (q, p) => {
        if (/^\s*INSERT INTO handoffs/i.test(q)) {
          arrived += 1;
          if (arrived === count) { release(); }
          await all;
        }
        return sql.run(q, p);
      },
    },
  };
}

const mkHandoff = (id: string, username: string) => ({
  id,
  username,
  payloadDigest: 'digest',
  trackCount: 10,
  chunkCount: 1,
  declaredBytes: 100,
  algorithmVersion: 1,
});

async function main() {
  console.log('\n-- schema applies --');
  const sql = freshDb();
  const control = await readControl(sql);
  check('control row seeded exactly once', control.max_concurrent_jobs === 50);
  check('starts runnable', canRun(control, NOW));

  console.log('\n-- fencing: the property the whole design rests on --');
  await insertJob(sql, 'j1');

  const leaseA = await acquireJob(sql, 'j1', NOW, 60);
  check('first acquisition succeeds', leaseA !== null);
  check('generation bumped on acquire', leaseA!.generation === 1, leaseA?.generation);

  const contended = await acquireJob(sql, 'j1', NOW, 60);
  check('second tick cannot acquire a held job', contended === null);

  await fencedJobUpdate(sql, leaseA!, 'cursor = ?', [50]);
  let job = await sql.first<any>('SELECT * FROM jobs WHERE id = ?', ['j1']);
  check('holder can write', job.cursor === 50);

  // The scenario fencing exists for: tick A stalls past its lease, tick B takes
  // over, then A's in-flight write lands.
  const later = NOW + 120;
  const leaseB = await acquireJob(sql, 'j1', later, 60);
  check('expired lease can be re-acquired', leaseB !== null);
  check('generation bumped again', leaseB!.generation === 2, leaseB?.generation);

  let fenced = false;
  try {
    await fencedJobUpdate(sql, leaseA!, 'cursor = ?', [999]);
  } catch (e) {
    fenced = e instanceof FencedError;
  }
  check('superseded tick is fenced out', fenced);
  job = await sql.first<any>('SELECT * FROM jobs WHERE id = ?', ['j1']);
  check('superseded write did not land', job.cursor === 50, job.cursor);

  await fencedJobUpdate(sql, leaseB!, 'cursor = ?', [100]);
  job = await sql.first<any>('SELECT * FROM jobs WHERE id = ?', ['j1']);
  check('new holder can write', job.cursor === 100);

  console.log('\n-- lease lifecycle --');
  await renewLease(sql, leaseB!, later, 300);
  job = await sql.first<any>('SELECT * FROM jobs WHERE id = ?', ['j1']);
  check('renew extends the lease', job.locked_until === later + 300);
  check('renew does not bump generation', job.generation === 2);

  await releaseJob(sql, leaseB!, later, later + 10);
  job = await sql.first<any>('SELECT * FROM jobs WHERE id = ?', ['j1']);
  check('release clears the lock', job.locked_until === 0);
  check('release records last_run_at', job.last_run_at === later);
  check('release does not bump generation', job.generation === 2);

  let stale = false;
  try {
    await renewLease(sql, leaseA!, later, 60);
  } catch (e) {
    stale = e instanceof FencedError;
  }
  check('renewing a superseded lease is fenced', stale);

  console.log('\n-- round-robin fairness --');
  const rr = freshDb();
  await insertJob(rr, 'old', { last_run_at: 100 });
  await insertJob(rr, 'new', { last_run_at: 900 });
  await insertJob(rr, 'mid', { last_run_at: 500 });
  await insertJob(rr, 'future', { next_eligible_at: NOW + 5000 });
  await insertJob(rr, 'locked', { locked_until: NOW + 5000 });
  await insertJob(rr, 'done', { state: 'completed', live_username: null });
  const due = await selectDueJobs(rr, NOW, 10);
  check('orders by last_run_at ascending, not by insertion',
    due.map((j) => j.id).join() === 'old,mid,new', due.map((j) => j.id));
  check('excludes not-yet-eligible jobs', !due.some((j) => j.id === 'future'));
  check('excludes leased jobs', !due.some((j) => j.id === 'locked'));
  check('excludes terminal jobs', !due.some((j) => j.id === 'done'));

  console.log('\n-- global controls --');
  const c = freshDb();
  await tripBreaker(c, NOW, 300);
  let ctl = await readControl(c);
  check('breaker blocks running', !canRun(ctl, NOW));
  check('breaker expires', canRun(ctl, NOW + 301));
  check('trip count recorded', ctl.breaker_trip_count === 1);

  // A concurrent tick seeing a shorter backoff must not shorten a longer one.
  await tripBreaker(c, NOW, 60);
  ctl = await readControl(c);
  check('breaker backoff never shortens',
    ctl.breaker_open_until === NOW + 300, ctl.breaker_open_until);

  await haltGlobally(c, NOW, 'error 26');
  ctl = await readControl(c);
  check('halt blocks running regardless of breaker', !canRun(ctl, NOW + 100000));

  const k = freshDb();
  await k.run('UPDATE control SET paused = 1 WHERE id = 1');
  check('kill switch blocks running', !canRun(await readControl(k), NOW));

  console.log('\n-- slot accounting --');
  const s = freshDb();
  let r = await reserveSlot(s, mkHandoff('h1', 'alice'), NOW, 3600, 2);
  check('first reservation succeeds', r.ok);
  check('reserved handoff counts as a slot', (await countCommittedSlots(s)) === 1);

  r = await reserveSlot(s, mkHandoff('h2', 'alice'), NOW, 3600, 2);
  check('second tab for the same user is refused',
    !r.ok && (r as any).reason === 'already_live', r);

  r = await reserveSlot(s, mkHandoff('h3', 'bob'), NOW, 3600, 2);
  check('a different user gets the last slot', r.ok);
  r = await reserveSlot(s, mkHandoff('h4', 'carol'), NOW, 3600, 2);
  check('capacity is enforced', !r.ok && (r as any).reason === 'at_capacity', r);

  console.log('\n-- concurrent reservations for different accounts cannot overbook (#199) --');
  {
    const raced = freshDb();
    await reserveSlot(raced, mkHandoff('r0', 'gina'), NOW, 3600, 2);
    const barrier = insertBarrier(raced);
    const results = await Promise.all([
      reserveSlot(barrier.db, mkHandoff('r1', 'hugo'), NOW, 3600, 2),
      reserveSlot(barrier.db, mkHandoff('r2', 'ines'), NOW, 3600, 2),
    ]);
    check('both reached the insert together', barrier.arrived() === 2, barrier.arrived());
    check('only one takes the last slot',
      results.filter((x) => x.ok).length === 1, results);
    check('the other is told the service is full',
      results.some((x) => !x.ok && x.reason === 'at_capacity'), results);
    const committedNow = await countCommittedSlots(raced);
    check('capacity is never exceeded', committedNow === 2, committedNow);
    const rows = await raced.all<{ id: string }>("SELECT id FROM handoffs WHERE id IN ('r1', 'r2')");
    check('and the refused one left no row', rows.length === 1, rows);

    // Anonymous preflights race for slots the same way.
    const anon = freshDb();
    await reserveSlot(anon, mkHandoff('a0', 'jo'), NOW, 3600, 2);
    const anonBarrier = insertBarrier(anon);
    const anonResults = await Promise.all([
      reserveSlot(anonBarrier.db, mkHandoff('a1', ''), NOW, 3600, 2),
      reserveSlot(anonBarrier.db, mkHandoff('a2', ''), NOW, 3600, 2),
    ]);
    check('two anonymous preflights cannot both take the last slot',
      anonResults.filter((x) => x.ok).length === 1
        && anonResults.some((x) => !x.ok && x.reason === 'at_capacity')
        && (await countCommittedSlots(anon)) === 2,
      anonResults);

    // Below capacity, distinct and anonymous reservations still all succeed.
    const room = freshDb();
    const ok = await Promise.all([
      reserveSlot(room, mkHandoff('k1', 'kai'), NOW, 3600, 3),
      reserveSlot(room, mkHandoff('k2', ''), NOW, 3600, 3),
      reserveSlot(room, mkHandoff('k3', ''), NOW, 3600, 3),
    ]);
    check('reservations under capacity are unaffected', ok.every((x) => x.ok), ok);
  }

  console.log('\n-- retained uploads count against storage, not just slots (#198) --');
  {
    /*
      Dormant jobs free their slot but keep their upload for the 30 days a
      take-back is promised. Slots alone admitted a full new set of jobs on top.
    */
    const full = freshDb();
    check('the test models the worker\'s own budget',
      BLOB_STORAGE_BUDGET_BYTES === STORAGE_BUDGET && MAX_JOB_COMPRESSED_BYTES === JOB_MAX_BYTES);
    await retain(full, 'dormant', STORAGE_BUDGET);
    const refused = await reserveSlot(full, mkHandoff('n1', 'newcomer'), NOW, 3600, 50);
    check('a store full of dormant uploads admits no new job, though slots are free',
      !refused.ok && refused.reason === 'at_capacity' && (await countCommittedSlots(full)) === 0, refused);
    const kept = await full.first<{ jobs: number; chunks: number; bytes: number }>(
      `SELECT (SELECT COUNT(*) FROM jobs WHERE state = 'dormant') AS jobs,
              (SELECT COUNT(*) FROM chunks) AS chunks,
              (SELECT SUM(compressed_bytes) FROM chunks) AS bytes`,
    );
    check('and the dormant jobs keep everything a take-back needs',
      kept!.jobs === 50 && kept!.chunks === 50 && kept!.bytes === STORAGE_BUDGET, kept);
    const probe = await admissionRoom(full);
    check('the capacity probe sees the same', !probe.storageAvailable && probe.slotsUsed === 0, probe);

    // A finished job's upload counts until the sweep deletes it.
    const unswept = freshDb();
    await retain(unswept, 'dormant', STORAGE_BUDGET - JOB_MAX_BYTES);
    await insertJob(unswept, 'finished', { state: 'completed', live_username: null });
    await insertChunk(unswept, 'finished', 0, JOB_MAX_BYTES);
    const behind = await reserveSlot(unswept, mkHandoff('n2', 'newcomer'), NOW, 3600, 50);
    check('a completed job the sweep has not reached counts too',
      !behind.ok && behind.reason === 'at_capacity', behind);
    await unswept.run("DELETE FROM chunks WHERE job_id = 'finished'");
    check('and its room comes back once swept',
      (await reserveSlot(unswept, mkHandoff('n2b', 'newcomer'), NOW, 3600, 50)).ok);

    // A preflight reserves a whole job's worth before anything is uploaded.
    const room = freshDb();
    await retain(room, 'dormant', STORAGE_BUDGET - JOB_MAX_BYTES - 4_000_000);
    const firstIn = await reserveSlot(room, mkHandoff('n3', 'first'), NOW, 3600, 50);
    const secondIn = await reserveSlot(room, mkHandoff('n4', 'second'), NOW, 3600, 50);
    check('room for one job admits one, while the other is still uploading',
      firstIn.ok && !secondIn.ok && secondIn.reason === 'at_capacity', { firstIn, secondIn });
    const anonIn = await reserveSlot(room, mkHandoff('n5', ''), NOW, 3600, 50);
    check('an anonymous preflight is held to the same budget',
      !anonIn.ok && anonIn.reason === 'at_capacity', anonIn);

    // What a pending job has uploaded is part of its reservation, not extra.
    const partway = freshDb();
    await retain(partway, 'dormant', STORAGE_BUDGET - 2 * JOB_MAX_BYTES);
    check('setup: the first upload is admitted',
      (await reserveSlot(partway, mkHandoff('u1', 'uploader'), NOW, 3600, 50)).ok);
    await insertJob(partway, 'upjob', { state: 'pending', username: 'uploader', live_username: 'uploader2' });
    await partway.run("UPDATE handoffs SET state = 'pending_upload', job_id = 'upjob' WHERE id = 'u1'");
    await insertChunk(partway, 'upjob', 0, 3_000_000);
    await insertChunk(partway, 'upjob', 1, 2_000_000);
    const alongside = await reserveSlot(partway, mkHandoff('u2', 'alongside'), NOW, 3600, 50);
    check('so the last job\'s worth is still free', alongside.ok, alongside);
    const over = await reserveSlot(partway, mkHandoff('u3', 'over'), NOW, 3600, 50);
    check('and nothing beyond it', !over.ok && over.reason === 'at_capacity', over);

    // A finished upload counts what it holds, once.
    const big = freshDb();
    await retain(big, 'dormant', STORAGE_BUDGET - 2 * JOB_MAX_BYTES);
    await insertJob(big, 'bigjob', { state: 'pending', username: 'big', live_username: 'big' });
    await big.run(
      `INSERT INTO handoffs (id, state, username, live_username, payload_digest, track_count,
          chunk_count, declared_bytes, algorithm_version, job_id, created_at, updated_at, expires_at)
       VALUES ('b1', 'finalizing', 'big', NULL, 'd', 10, 1, 1, 1, 'bigjob', ?, ?, ?)`,
      [NOW, NOW, NOW + 3600],
    );
    await insertChunk(big, 'bigjob', 0, JOB_MAX_BYTES);
    check('a finished upload counts its bytes once',
      (await reserveSlot(big, mkHandoff('b2', 'next'), NOW, 3600, 50)).ok);

    // Two accounts racing for the last job's worth of storage.
    const raced = freshDb();
    await retain(raced, 'dormant', STORAGE_BUDGET - JOB_MAX_BYTES);
    const barrier = insertBarrier(raced);
    const results = await Promise.all([
      reserveSlot(barrier.db, mkHandoff('c1', 'racer1'), NOW, 3600, 50),
      reserveSlot(barrier.db, mkHandoff('c2', 'racer2'), NOW, 3600, 50),
    ]);
    check('concurrent preflights cannot both take the last storage',
      barrier.arrived() === 2 && results.filter((x) => x.ok).length === 1
        && results.some((x) => !x.ok && x.reason === 'at_capacity'),
      results);
  }

  console.log('\n-- retained jobs\' batch rows count against the main database (#215) --');
  {
    /*
      Uploads compress to a few bytes a play, so dormant jobs whose plays were
      sent fit the blob budget many times over while their settled batch rows
      (~84 bytes a play) fill the main database. 75 dormant jobs of 40,000
      plays in 100 KB each are 7.5 MB of blobs and 3,000,000 plays of rows.
    */
    check('the test models the worker\'s own budget', RETAINED_PLAYS_BUDGET === PLAYS_BUDGET);
    const full = freshDb();
    await retainPlays(full, 'dormant', PLAYS_BUDGET);
    const refused = await reserveSlot(full, mkHandoff('p1', 'newcomer'), NOW, 3600, 50);
    check('dormant jobs\' batch rows at the budget admit no new job, though slots and blobs are free',
      !refused.ok && refused.reason === 'at_capacity', refused);
    const anon = await reserveSlot(full, mkHandoff('p1a', ''), NOW, 3600, 50);
    check('nor an anonymous one', !anon.ok && anon.reason === 'at_capacity', anon);
    const kept = await full.first<{ jobs: number; batches: number; chunks: number }>(
      `SELECT (SELECT COUNT(*) FROM jobs WHERE state = 'dormant') AS jobs,
              (SELECT COUNT(*) FROM batches) AS batches,
              (SELECT COUNT(*) FROM chunks) AS chunks`,
    );
    check('and the dormant jobs\' rows stay intact',
      kept!.jobs === 75 && kept!.batches === PLAYS_BUDGET / 50 && kept!.chunks === 75, kept);
    const probe = await admissionRoom(full);
    check('the capacity probe reports no plays left',
      probe.playsLeft === 0 && probe.storageAvailable && probe.slotsUsed === 0, probe);

    // Room is counted in plays: what fits is admitted, one more play is not.
    const near = freshDb();
    await retainPlays(near, 'dormant', PLAYS_BUDGET - 15_000);
    const tooMany = await reserveSlot(near, { ...mkHandoff('p2', 'big'), trackCount: 15_001 }, NOW, 3600, 50);
    check('a queue one play over the room is refused', !tooMany.ok && tooMany.reason === 'at_capacity', tooMany);
    check('the probe advertises the room left', (await admissionRoom(near)).playsLeft === 15_000);
    const fits = await reserveSlot(near, { ...mkHandoff('p3', 'fits'), trackCount: 10_000 }, NOW, 3600, 50);
    check('one that fits is admitted', fits.ok, fits);
    const after = await reserveSlot(near, { ...mkHandoff('p4', 'after'), trackCount: 5_001 }, NOW, 3600, 50);
    check('and an open handoff holds its declared plays', !after.ok && after.reason === 'at_capacity', after);

    // A handoff with a job is counted through the job, once.
    await insertJob(near, 'fitsjob', {
      state: 'pending', username: 'fits', live_username: 'fits2', total_tracks: 10_000,
    });
    await near.run("UPDATE handoffs SET state = 'pending_upload', job_id = 'fitsjob' WHERE id = 'p3'");
    const exact = await reserveSlot(near, { ...mkHandoff('p5', 'exact'), trackCount: 5_000 }, NOW, 3600, 50);
    check('a handoff\'s job is not counted twice', exact.ok, exact);

    // Ended jobs stop counting once the sweep has deleted their rows.
    const swept = freshDb();
    await retainPlays(swept, 'dormant', PLAYS_BUDGET);
    await swept.run("UPDATE jobs SET state = 'cancelled' WHERE id = 'dormant0'");
    check('an expired job still counts until swept',
      !(await reserveSlot(swept, mkHandoff('p6', 'next'), NOW, 3600, 50)).ok);
    await swept.batch([
      { query: "DELETE FROM chunks WHERE job_id = 'dormant0'" },
      { query: "DELETE FROM batches WHERE job_id = 'dormant0'" },
    ]);
    check('and its room comes back after',
      (await reserveSlot(swept, mkHandoff('p7', 'next'), NOW, 3600, 50)).ok);

    // Two accounts racing for the last room.
    const raced = freshDb();
    await retainPlays(raced, 'dormant', PLAYS_BUDGET - 10);
    const barrier = insertBarrier(raced);
    const results = await Promise.all([
      reserveSlot(barrier.db, mkHandoff('q1', 'racer1'), NOW, 3600, 50),
      reserveSlot(barrier.db, mkHandoff('q2', 'racer2'), NOW, 3600, 50),
    ]);
    check('concurrent preflights cannot both take the last plays',
      barrier.arrived() === 2 && results.filter((x) => x.ok).length === 1
        && results.some((x) => !x.ok && x.reason === 'at_capacity'),
      results);
  }

  console.log('\n-- a handoff that produced a job is not counted twice --');
  await insertJob(s, 'jobA', { username: 'alice', live_username: 'alice', state: 'pending' });
  await s.run("UPDATE handoffs SET job_id = 'jobA', state = 'pending_upload' WHERE id = 'h1'");
  const committed = await countCommittedSlots(s);
  check('handoff with a job row counts once, not twice', committed === 2, committed);

  console.log('\n-- handoff transitions are CAS --');
  const h = freshDb();
  await reserveSlot(h, mkHandoff('hx', 'dave'), NOW, 3600, 10);
  check('issued -> exchanging', await transitionHandoff(h, 'hx', 'issued', 'exchanging', NOW));
  check('a duplicate callback loses the race',
    !(await transitionHandoff(h, 'hx', 'issued', 'exchanging', NOW)));
  check('cannot skip states',
    !(await transitionHandoff(h, 'hx', 'pending_upload', 'active', NOW)));

  check('exchanging -> pending_upload',
    await transitionHandoff(h, 'hx', 'exchanging', 'pending_upload', NOW, 'job_id = ?', ['jx']));
  let hrow = await h.first<any>("SELECT * FROM handoffs WHERE id = 'hx'");
  check('extra set clause applied', hrow.job_id === 'jx');
  check('slot still held mid-flow', hrow.live_username === 'dave');

  check('pending_upload -> finalizing',
    await transitionHandoff(h, 'hx', 'pending_upload', 'finalizing', NOW));
  check('finalizing -> active', await transitionHandoff(h, 'hx', 'finalizing', 'active', NOW));
  hrow = await h.first<any>("SELECT * FROM handoffs WHERE id = 'hx'");
  check('terminal handoff releases the username lock', hrow.live_username === null);

  const again = await reserveSlot(h, mkHandoff('hy', 'dave'), NOW, 3600, 10);
  check('username reusable once the handoff is terminal', again.ok);

  console.log('\n-- a live job blocks a new handoff --');
  const g = freshDb();
  await insertJob(g, 'jz', { username: 'erin', live_username: 'erin' });
  const blocked = await reserveSlot(g, mkHandoff('hz', 'erin'), NOW, 3600, 10);
  check('cannot hand off while a job is already live',
    !blocked.ok && (blocked as any).reason === 'already_live', blocked);

  console.log('\n-- unique indexes are enforced by the database, not just code --');
  const u = freshDb();
  await insertJob(u, 'ja', { username: 'frank', live_username: 'frank' });
  let threw = false;
  try {
    await insertJob(u, 'jb', { username: 'frank', live_username: 'frank' });
  } catch {
    threw = true;
  }
  check('two live jobs for one user are impossible', threw);
  await insertJob(u, 'jc', { username: 'frank', live_username: null, state: 'completed' });
  await insertJob(u, 'jd', { username: 'frank', live_username: null, state: 'cancelled' });
  const frankRows = await u.all('SELECT id FROM jobs WHERE username = ?', ['frank']);
  check('but terminal rows accumulate freely', frankRows.length === 3, frankRows.length);

  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
