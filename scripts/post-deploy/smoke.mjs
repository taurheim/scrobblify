#!/usr/bin/env node
// HTTP checks against the live site and worker. Run after every deploy and on
// a schedule by .github/workflows/post-deploy.yml; see "Post-deploy checks" in
// AGENTS.md. Node 18+ (global fetch), no dependencies.
//
//   node scripts/post-deploy/smoke.mjs [--expect-sha <full sha>] [--out results.json]
//
// --expect-sha waits (up to EXPECT_SHA_WAIT_MS) for version.json to name that
// commit, so a deploy that silently didn't reach the server fails here.
// Exits 1 if any check fails; always writes the results file when asked.

import { writeFileSync } from 'node:fs';

const SITE = process.env.SMOKE_SITE || 'https://savas.ca/scrobblify/';
const WORKER = process.env.SMOKE_WORKER || 'https://api.savas.ca/scrobblify/';
const EXPECT_SHA_WAIT_MS = Number(process.env.EXPECT_SHA_WAIT_MS || 10 * 60 * 1000);
const UA = 'scrobblify-post-deploy-check';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const results = [];
function record(check, ok, detail) {
  results.push({ check, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${check}${detail ? ` — ${detail}` : ''}`);
}

async function get(url, init = {}) {
  // Cache-busting query so Cloudflare or an intermediary can't answer with an
  // older copy (the same reason BuildCheck.ts adds ?t=).
  const u = new URL(url);
  u.searchParams.set('t', `${Date.now()}`);
  return fetch(u, {
    redirect: 'manual',
    ...init,
    headers: { 'user-agent': UA, 'cache-control': 'no-cache', ...(init.headers || {}) },
    signal: AbortSignal.timeout(20000),
  });
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// True when `deployed` is a later commit than `expected` on GitHub: a newer
// deploy went live before this check ran, which is not a failure.
async function isNewer(expected, deployed) {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY } = process.env;
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !deployed) return false;
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/compare/${expected}...${deployed}`, {
      headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': UA },
      signal: AbortSignal.timeout(20000),
    });
    return res.ok && (await res.json()).status === 'ahead';
  } catch {
    return false;
  }
}

async function checkVersion(expectSha) {
  const deadline = Date.now() + (expectSha ? EXPECT_SHA_WAIT_MS : 0);
  let last;
  for (;;) {
    try {
      const res = await get(new URL('version.json', SITE));
      const cc = res.headers.get('cache-control') || '';
      last = res.ok ? await res.json() : { status: res.status };
      const newer = res.ok && expectSha && last.fullSha !== expectSha && await isNewer(expectSha, last.fullSha);
      if (res.ok && (!expectSha || last.fullSha === expectSha || newer)) {
        const note = newer ? `; a newer build than ${expectSha.slice(0, 7)} is already live` : '';
        record('version.json is served', true, `build ${last.run} (${last.sha}), built ${last.builtAt}${note}`);
        record('version.json has Cache-Control: no-cache', /no-cache/.test(cc), cc || 'no Cache-Control header');
        return last;
      }
    } catch (e) {
      last = { error: String(e) };
    }
    if (Date.now() >= deadline) break;
    await sleep(20000);
  }
  record(
    expectSha ? `version.json names the deployed commit ${expectSha.slice(0, 7)}` : 'version.json is served',
    false,
    `last answer: ${JSON.stringify(last)}`,
  );
  return null;
}

async function checkIndex() {
  const res = await get(SITE);
  const cc = res.headers.get('cache-control') || '';
  record('index.html answers 200', res.status === 200, `HTTP ${res.status}`);
  // #136: without it, stale index.html copies boot superseded builds for days.
  record('index.html has Cache-Control: no-cache', /no-cache/.test(cc), cc || 'no Cache-Control header');
  const html = await res.text();
  const assets = [...html.matchAll(/(?:src|href)="(\/scrobblify\/(?:js|css)\/[^"]+)"/g)].map((m) => m[1]);
  record('index.html references its js/css bundles', assets.some((a) => a.endsWith('.js')), `${assets.length} assets`);
  for (const path of assets) {
    const a = await get(new URL(path, SITE));
    const type = a.headers.get('content-type') || '';
    const body = await a.text();
    const wantJs = path.endsWith('.js');
    const typeOk = wantJs ? /javascript/.test(type) : /css/.test(type);
    // A missing chunk answered with the SPA fallback is `200 text/html` and
    // breaks every visitor with "Unexpected token '<'" (see AGENTS.md).
    const ok = a.status === 200 && typeOk && !body.trimStart().startsWith('<');
    record(`bundle ${path}`, ok, `HTTP ${a.status}, ${type}, ${body.length} bytes`);
  }
}

async function checkRouting() {
  // Deep link: the SPA fallback in public/.htaccess must serve index.html.
  const deep = await get(new URL('scrobble', SITE));
  const deepBody = await deep.text();
  record('deep link /scrobblify/scrobble serves the app', deep.status === 200 && /<div id="app"/.test(deepBody), `HTTP ${deep.status}`);
  // Missing chunks must 404, not fall back to index.html.
  const missing = await get(new URL(`js/post-deploy-check-${Date.now()}.js`, SITE));
  record('a missing js chunk answers 404', missing.status === 404, `HTTP ${missing.status}`);
}

async function checkWorker() {
  const res = await get(new URL('capacity', WORKER));
  let body = null;
  try { body = await res.json(); } catch { /* reported below */ }
  const shapeOk = body && typeof body.available === 'boolean' && Number.isFinite(body.used) && Number.isFinite(body.capacity);
  record('worker /capacity answers', res.status === 200 && shapeOk, `HTTP ${res.status} ${JSON.stringify(body)}`);
  if (shapeOk) {
    // Capacity accounting can't exceed its own limit (#199 overbooked it).
    record('worker capacity is not overbooked', body.used <= body.capacity, `${body.used} / ${body.capacity}`);
  }
}

async function main() {
  const expectSha = arg('--expect-sha');
  const out = arg('--out');
  for (const step of [() => checkVersion(expectSha), checkIndex, checkRouting, checkWorker]) {
    try {
      await step();
    } catch (e) {
      record(`${step.name || 'check'} ran`, false, String(e));
    }
  }
  if (out) writeFileSync(out, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}

main();
