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
 *
 * A test passes only by exiting 0 through `test/harness.ts`'s `run(main)`.
 * Each one runs with `test-exit-hook.cjs` preloaded, which fails a test whose
 * event loop empties first: one stalled on a promise that never settles used
 * to exit 0 halfway through and count as passed (#194). A test that runs
 * longer than five minutes fails too.
 *
 * `node scripts/run-tests.mjs [dir]` runs the `*.test.ts` directly inside
 * `dir` (default `test/`; subdirectories aren't scanned, which keeps
 * `test/fixtures/` out of the suite). `runner.test.ts` uses that to run the
 * runner against its fixtures, so each run builds into its own
 * `.test-build-<pid>/` and removes it afterwards.
 */
import { readdirSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, `.test-build-${process.pid}`);
const testDir = process.argv[2] ? resolve(process.argv[2]) : join(root, 'test');
const exitHook = join(root, 'scripts', 'test-exit-hook.cjs');
const esbuild = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild');

const tests = readdirSync(testDir).filter((f) => f.endsWith('.test.ts'));
if (tests.length === 0) {
  console.error('No tests found.');
  process.exit(1);
}
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

let failed = 0;
for (const test of tests) {
  const out = join(outDir, test.replace(/\.ts$/, '.cjs'));
  const build = spawnSync(esbuild, [
    join(testDir, test),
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
    continue;
  }

  console.log(`\n=== ${test} ===`);
  const run = spawnSync(process.execPath, ['--no-warnings', '--require', exitHook, out], {
    stdio: 'inherit',
    timeout: 300000,
  });
  if (run.status !== 0) {
    if (run.error) console.error(`${test}: ${run.error.message}`);
    failed += 1;
  }
}

rmSync(outDir, { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
