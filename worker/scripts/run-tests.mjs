/**
 * Bundles and runs every `worker/test/*.test.ts`.
 *
 * esbuild rather than ts-node so the tests execute the same way the worker is
 * built, and so a TypeScript-only construct that esbuild cannot handle fails
 * here rather than at deploy time. `node:*` stays external because the worker
 * bundle must never contain Node built-ins, but the tests may use them.
 *
 * The `@` alias and the posthog stub exist so this runner can also execute
 * tests against the *client* modules in `../src`. The Vue app has no unit
 * runner of its own — its only automated coverage is Playwright, which drives
 * a dev server with no background API configured and therefore cannot reach
 * the handoff code at all. Bundling those modules here is the only way that
 * logic can be tested. Analytics is stubbed because importing `posthog-js`
 * under Node touches browser globals that do not exist.
 */
import { readdirSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, '.test-build');
const esbuild = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const tests = readdirSync(join(root, 'test')).filter((f) => f.endsWith('.test.ts'));
if (tests.length === 0) {
  console.error('No tests found.');
  process.exit(1);
}

let failed = 0;
/** Files that did not pass, in the order they were run.
 *
 * Until now the per-file banner was the only place a failure was visible: when
 * several files fail, the exit code is the last line and the names are
 * scattered through the log, so a CI reader (or `... | tail`) sees `exit 1`
 * with nothing naming what broke. 2026-11-30: nine files died on `import 'node:sqlite'`
 * under Node 20, the log's tail was the last file's `ALL PASSED`, and the red
 * build had to be bisected by hand. */
const failures = [];
for (const test of tests) {
  const out = join(outDir, test.replace(/\.ts$/, '.cjs'));
  const build = spawnSync(esbuild, [
    join(root, 'test', test),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--external:node:*',
    `--alias:@=${join(root, '..', 'src')}`,
    `--alias:posthog-js=${join(root, 'test', 'stubs', 'posthog.ts')}`,
    // Same as [alias] in wrangler.toml: src/shared/ must not need the root install.
    `--alias:blueimp-md5=${join(root, 'node_modules', 'blueimp-md5')}`,
    `--outfile=${out}`,
  ], { stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });

  if (build.status !== 0) {
    console.error(`\n${test}: build failed`);
    failed += 1;
    failures.push(`${test}: build failed (esbuild exit ${build.status})`);
    continue;
  }

  console.log(`\n=== ${test} ===`);
  const run = spawnSync(process.execPath, ['--no-warnings', out], { stdio: 'inherit' });
  if (run.status !== 0) {
    failed += 1;
    failures.push(`${test}: tests failed (exit ${run.status}${run.signal ? `, signal ${run.signal}` : ''})`);
  }
}

/* A red build has to say which file went red, or the exit code is the only
 * surviving evidence of it. On stdout, not stderr: the log being read is
 * usually `npm test 2>&1 | tail` or a CI step's combined output, and a summary
 * that a pipe can drop is the same bug one layer down. Printed on green too --
 * the file count is what tells a reader the run was not silently truncated. */
if (failures.length > 0) {
  console.log(`\n${failures.length} of ${tests.length} test file(s) failed:`);
  for (const line of failures) {
    console.log(`  - ${line}`);
  }
} else {
  console.log(`\nall ${tests.length} test file(s) passed`);
}

process.exit(failed === 0 ? 0 : 1);
