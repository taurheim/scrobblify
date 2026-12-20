#!/usr/bin/env node
// Compares the newest deployed build's telemetry with the builds before it,
// and the worker's last 6 hours with its previous week. Run on a schedule by
// .github/workflows/post-deploy.yml; see "Post-deploy checks" in AGENTS.md.
//
//   POSTHOG_API_KEY=… POSTHOG_PROJECT_ID=… node scripts/post-deploy/telemetry.mjs [--out results.json]
//
// POSTHOG_API_KEY is a personal API key with the query:read scope. Without
// it (or the project id) the check is skipped, not failed.
//
// Only aggregate counts are printed: results end up in public GitHub issues,
// so never add usernames, distinct ids or raw error messages here.

import { writeFileSync } from 'node:fs';

const HOST = (process.env.POSTHOG_HOST || 'https://us.posthog.com').replace(/\/+$/, '');
const KEY = process.env.POSTHOG_API_KEY;
const PROJECT = process.env.POSTHOG_PROJECT_ID;
// A build needs this many distinct users before its rates are judged; fewer
// is noise (a fresh deploy, a quiet night).
const MIN_USERS = Number(process.env.TELEMETRY_MIN_USERS || 25);
const APP = "properties.app = 'scrobblify'";
const WINDOW = 'timestamp >= now() - INTERVAL 14 DAY';

const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : undefined;
const results = [];
function record(check, ok, detail) {
  results.push({ check, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${check}${detail ? ` — ${detail}` : ''}`);
}
function finish(code) {
  if (out) writeFileSync(out, JSON.stringify(results, null, 2));
  process.exitCode = code;
}

async function hogql(query) {
  const res = await fetch(`${HOST}/api/projects/${PROJECT}/query/`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
    signal: AbortSignal.timeout(60000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`PostHog query failed: HTTP ${res.status} ${body.detail || body.error || ''}`.trim());
  return body.results.map((row) => Object.fromEntries(body.columns.map((c, i) => [c, row[i]])));
}

const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : 'n/a');
const rate = (n, d) => (d ? n / d : 0);

async function currentBuild() {
  const rows = await hogql(`
    SELECT toString(properties.build_number) AS build, uniq(distinct_id) AS users, min(timestamp) AS first_seen
    FROM events
    WHERE ${APP} AND ${WINDOW} AND properties.build_number IS NOT NULL
    GROUP BY build ORDER BY users DESC LIMIT 100`);
  const numbered = rows.filter((r) => /^\d+$/.test(r.build)).sort((a, b) => Number(b.build) - Number(a.build));
  return numbered[0];
}

async function checkBuild(cur) {
  const b = `'${cur.build}'`;
  const rows = await hogql(`
    SELECT if(toString(properties.build_number) = ${b}, 'cur', 'base') AS grp,
      uniq(distinct_id) AS users,
      uniqIf(distinct_id, event = 'scrobblify_error') AS error_users,
      uniqIf(distinct_id, event = 'upload_parse_started') AS parse_started,
      uniqIf(distinct_id, event = 'upload_parse_completed') AS parse_completed,
      uniqIf(distinct_id, event = 'scrobble_stopped') AS stop_users,
      uniqIf(distinct_id, event = 'scrobble_stopped' AND properties.auto_saved != true) AS unsaved_stop_users,
      uniqIf(distinct_id, event = 'scrobble_stopped' AND properties.reason = 'not_authenticated') AS not_auth_users,
      uniqIf(distinct_id, event = 'stale_build_detected' AND properties.reloaded_for_latest = true) AS stale_reload_users,
      uniqIf(distinct_id, event = 'chunk_load_failed') AS chunk_fail_users,
      countIf(toFloat(properties.completion_pct) > 100
        OR toFloat(properties.total_succeeded) > toFloat(properties.original_total_tracks)) AS impossible_counters
    FROM events
    WHERE ${APP} AND ${WINDOW} AND properties.build_number IS NOT NULL
    GROUP BY grp`);
  const c = rows.find((r) => r.grp === 'cur');
  const base = rows.find((r) => r.grp === 'base') || { users: 0 };
  if (!c || c.users < MIN_USERS) {
    record(`build ${cur.build} has enough users to judge`, true, `${c ? c.users : 0} users so far (need ${MIN_USERS}); checked next run`);
    return false;
  }
  const label = `build ${cur.build}`;

  const curErr = rate(c.error_users, c.users);
  const baseErr = rate(base.error_users, base.users);
  record(
    `${label}: share of users hitting an error is not up sharply`,
    !(c.error_users >= 5 && curErr > Math.max(2 * baseErr, baseErr + 0.05)),
    `${pct(c.error_users, c.users)} of ${c.users} users vs ${pct(base.error_users, base.users)} on earlier builds`,
  );

  const curParse = rate(c.parse_completed, c.parse_started);
  const baseParse = rate(base.parse_completed, base.parse_started);
  record(
    `${label}: uploads still finish parsing`,
    !(c.parse_started >= 10 && curParse < baseParse - 0.15),
    `${pct(c.parse_completed, c.parse_started)} of ${c.parse_started} vs ${pct(base.parse_completed, base.parse_started)}`,
  );

  // AGENTS.md: this reason "should stay at zero; any occurrence means some
  // other route into the loop skips signing in".
  record(`${label}: no run stops as not_authenticated`, c.not_auth_users === 0, `${c.not_auth_users} users`);

  record(
    `${label}: stops still save progress`,
    !(c.unsaved_stop_users >= 3 && rate(c.unsaved_stop_users, c.stop_users) > 2 * rate(base.unsaved_stop_users, base.stop_users)),
    `${c.unsaved_stop_users} of ${c.stop_users} stopping users unsaved vs ${pct(base.unsaved_stop_users, base.stop_users)} before`,
  );

  // A reload that comes back stale means something is caching index.html again (#136).
  record(`${label}: reloading reaches the newest build`, c.stale_reload_users < 3, `${c.stale_reload_users} users still stale after reloading`);

  record(
    `${label}: route chunks load`,
    !(c.chunk_fail_users >= 5 && rate(c.chunk_fail_users, c.users) > 0.03),
    `${c.chunk_fail_users} users with chunk_load_failed`,
  );

  record(
    `${label}: progress counters stay possible`,
    !(c.impossible_counters > 0 && rate(c.impossible_counters, c.users) > 2 * rate(base.impossible_counters, base.users)),
    `${c.impossible_counters} events over 100% or above the import size vs ${base.impossible_counters || 0} on earlier builds`,
  );
  return { cur: c, base };
}

async function checkErrorContexts(cur, totals) {
  const b = `'${cur.build}'`;
  const rows = await hogql(`
    SELECT toString(properties.context) AS context,
      uniqIf(distinct_id, toString(properties.build_number) = ${b}) AS cur_users,
      uniqIf(distinct_id, toString(properties.build_number) != ${b}) AS base_users
    FROM events
    WHERE event = 'scrobblify_error' AND ${APP} AND ${WINDOW} AND properties.build_number IS NOT NULL
    GROUP BY context ORDER BY cur_users DESC LIMIT 100`);
  const flagged = rows.filter((r) => {
    if (r.cur_users >= 3 && r.base_users === 0) return true;
    return r.cur_users >= 5
      && rate(r.cur_users, totals.cur.users) > 3 * rate(r.base_users, totals.base.users);
  });
  record(
    `build ${cur.build}: no new or surging error context`,
    flagged.length === 0,
    flagged.length
      ? flagged.map((r) => `${r.context}: ${r.cur_users} users (vs ${r.base_users} on earlier builds)`).join('; ')
      : `${rows.length} contexts checked`,
  );
}

async function checkWorker() {
  const rows = await hogql(`
    SELECT event,
      countIf(timestamp >= now() - INTERVAL 6 HOUR) AS last_6h,
      countIf(timestamp < now() - INTERVAL 6 HOUR) AS prev,
      uniqIf(distinct_id, timestamp >= now() - INTERVAL 6 HOUR) AS users_6h
    FROM events
    WHERE ${APP} AND timestamp >= now() - INTERVAL 7 DAY
      AND event IN ('scrobble_library_unreadable', 'scrobble_network_error', 'background_handoff_failed',
                    'background_handoff_return_rejected')
    GROUP BY event`);
  const prevHours = 7 * 24 - 6;
  for (const r of rows) {
    const perHour = r.last_6h / 6;
    const basePerHour = r.prev / prevHours;
    record(
      `worker: ${r.event} is not spiking`,
      !(r.last_6h >= 10 && r.users_6h >= 3 && perHour > 4 * basePerHour),
      `${r.last_6h} in the last 6h (${r.users_6h} users) vs ${(basePerHour * 6).toFixed(1)} per 6h over the week`,
    );
  }
  if (!rows.length) record('worker: no failure events spiking', true, 'none in the last week');
}

async function main() {
  if (!KEY || !PROJECT) {
    console.log('POSTHOG_API_KEY / POSTHOG_PROJECT_ID not set: telemetry checks skipped.');
    results.push({ check: 'telemetry', ok: true, skipped: true, detail: 'POSTHOG_API_KEY / POSTHOG_PROJECT_ID not configured' });
    finish(0);
    return;
  }
  try {
    const cur = await currentBuild();
    if (!cur) {
      record('PostHog has scrobblify events from a numbered build', false, 'none in 14 days: is analytics capturing at all?');
    } else {
      console.log(`Newest build: ${cur.build} (${cur.users} users, first seen ${cur.first_seen})`);
      const totals = await checkBuild(cur);
      if (totals) await checkErrorContexts(cur, totals);
    }
    await checkWorker();
  } catch (e) {
    record('telemetry queries ran', false, String(e.message || e));
  }
  finish(results.some((r) => !r.ok) ? 1 : 0);
}

main();
