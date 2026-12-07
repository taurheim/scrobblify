/**
 * Self-test for `scripts/run-tests.mjs` (#194): a test file that stops on a
 * promise that never settles must fail the run, not pass it with exit code 0,
 * and one that finishes through the harness must still pass.
 *
 * The fixtures live in a subdirectory, which the runner doesn't scan, so they
 * only ever run from here.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { run } from './harness';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log(`ok   ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}`, detail ?? '');
  }
}

function main() {
  // This bundle runs from worker/.test-build-<pid>/.
  const workerDir = join(__dirname, '..');
  const runner = join(workerDir, 'scripts', 'run-tests.mjs');
  const fixtures = join(workerDir, 'test', 'fixtures', 'runner');
  const runFixture = (name: string) => spawnSync(
    process.execPath,
    [runner, join(fixtures, name)],
    { cwd: workerDir, encoding: 'utf8', timeout: 120000 },
  );

  const hung = runFixture('hang');
  const hungOutput = `${hung.stdout}${hung.stderr}`;
  check('a test stalled on an unsettled promise fails the runner', hung.status === 1,
    { status: hung.status, error: hung.error, output: hungOutput });
  check('the runner says the test stopped with work pending',
    hungOutput.includes('test stopped with work still pending'), hungOutput);
  check('the stalled test never reached its end', !hungOutput.includes('ALL PASSED'), hungOutput);

  const passed = runFixture('pass');
  const passedOutput = `${passed.stdout}${passed.stderr}`;
  check('a test that finishes through the harness passes the runner', passed.status === 0,
    { status: passed.status, error: passed.error, output: passedOutput });
  check('the finished test ran to its end', passedOutput.includes('ALL PASSED'), passedOutput);
  check('a finished test is not reported as stalled',
    !passedOutput.includes('work still pending'), passedOutput);

  if (failures > 0) {
    console.log(`\n${failures} FAILURES`);
    process.exitCode = 1;
    return;
  }
  console.log('\nALL PASSED');
}

run(main);
