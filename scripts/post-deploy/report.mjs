#!/usr/bin/env node
// Turns post-deploy check results into one rolling GitHub issue (label
// `post-deploy`): opened and assigned to the repo owner when something fails,
// commented on when the set of failures changes, closed once everything
// passes again. See "Post-deploy checks" in AGENTS.md.
//
//   node scripts/post-deploy/report.mjs smoke.json telemetry.json ...
//
// Extra results can come in as EXTRA_RESULTS='[{"check":…,"ok":…,"detail":…}]'.
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, RUN_URL, ASSIGNEE, TRIGGER.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, appendFileSync } from 'node:fs';

const { GITHUB_TOKEN, GITHUB_REPOSITORY, RUN_URL = '', ASSIGNEE, TRIGGER = '' } = process.env;
const LABEL = 'post-deploy';
const TITLE = 'Production check failing';
const api = `https://api.github.com/repos/${GITHUB_REPOSITORY}`;

async function gh(path, init = {}) {
  // DRY_RUN=1: read-only calls go through, writes are only printed.
  if (process.env.DRY_RUN && init.method) {
    console.log(`[dry run] ${init.method} ${path} ${init.body || ''}`.slice(0, 400));
    return init.method === 'POST' && path === '/issues' ? { number: 0 } : {};
  }
  const res = await fetch(`${api}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      ...(init.headers || {}),
    },
  });
  if (!res.ok && res.status !== 422) throw new Error(`GitHub ${init.method || 'GET'} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

const results = [];
for (const file of process.argv.slice(2)) {
  if (existsSync(file)) results.push(...JSON.parse(readFileSync(file, 'utf8')));
  else results.push({ check: `${file} was produced`, ok: false, detail: 'the step crashed before writing results' });
}
if (process.env.EXTRA_RESULTS) results.push(...JSON.parse(process.env.EXTRA_RESULTS));

const failing = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.skipped);
const line = (r) => `- ${r.ok ? (r.skipped ? '⏭️' : '✅') : '❌'} **${r.check}**${r.detail ? `: ${r.detail}` : ''}`;
const table = results.map(line).join('\n');
const fingerprint = createHash('sha1').update(failing.map((r) => r.check).sort().join('\n')).digest('hex').slice(0, 12);
const marker = `<!-- post-deploy-failing:${fingerprint} -->`;

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Post-deploy checks (${TRIGGER})\n\n${table}\n`);
}
console.log(table);

async function main() {
  await gh('/labels', { method: 'POST', body: JSON.stringify({ name: LABEL, color: 'B60205', description: 'Opened by the post-deploy checks' }) });
  const open = (await gh(`/issues?state=open&labels=${LABEL}&per_page=10`)).filter((i) => !i.pull_request);
  const issue = open[0];

  if (!failing.length) {
    if (issue) {
      await gh(`/issues/${issue.number}/comments`, { method: 'POST', body: JSON.stringify({ body: `All production checks pass again (${TRIGGER}). Closing.\n\n${table}\n\n${RUN_URL}` }) });
      await gh(`/issues/${issue.number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: 'completed' }) });
      console.log(`Closed #${issue.number}`);
    }
    return;
  }

  const body = `${marker}\nThe post-deploy checks found a problem in production (${TRIGGER}).\n\n${table}\n\nRun: ${RUN_URL}\n\nHow to read these and what each check means: "Post-deploy checks" in AGENTS.md. This issue closes itself once every check passes.`;
  if (!issue) {
    const created = await gh('/issues', {
      method: 'POST',
      body: JSON.stringify({ title: TITLE, body, labels: [LABEL, 'bug'], assignees: ASSIGNEE ? [ASSIGNEE] : [] }),
    });
    console.log(`Opened #${created.number}`);
    return;
  }
  // Only speak up when what's failing changed, so a standing failure doesn't
  // post every three hours.
  const comments = await gh(`/issues/${issue.number}/comments?per_page=100`);
  const lastMarker = [issue.body, ...comments.map((c) => c.body)].reverse().find((b) => /post-deploy-failing:/.test(b || ''));
  if (lastMarker && lastMarker.includes(marker)) {
    console.log(`#${issue.number} already reports these failures`);
    return;
  }
  await gh(`/issues/${issue.number}/comments`, { method: 'POST', body: JSON.stringify({ body: body.replace('found a problem', 'now reports a different set of problems') }) });
  console.log(`Commented on #${issue.number}`);
}

main()
  .then(() => {
    if (skipped.length) console.log(`${skipped.length} check(s) skipped`);
    process.exitCode = failing.length ? 1 : 0;
  })
  .catch((e) => { console.error(e); process.exitCode = 2; });
