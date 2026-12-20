/**
 * Preloaded into every test by run-tests.mjs (#194). A test that awaits a
 * promise nothing will settle, with no timers or I/O left, would otherwise
 * exit with code 0 halfway through. `beforeExit` doesn't fire on an explicit
 * `process.exit()`, which is how `test/harness.ts` ends a finished test, so
 * reaching it means the test stopped before its end.
 */
process.on('beforeExit', () => {
  console.error('test stopped with work still pending (an awaited promise never settled)');
  process.exitCode = 1;
});
