/**
 * Every `*.test.ts` ends with `run(main)`, so finishing is explicit (#194).
 *
 * It waits for `main` and then exits: 1 if `main` threw or rejected or set
 * `process.exitCode`, else 0. `scripts/run-tests.mjs` preloads
 * `scripts/test-exit-hook.cjs`, which fails any test whose event loop empties
 * before that exit, i.e. one stalled on a promise that never settles. A test
 * file that just returns without calling `run` is reported as stalled too.
 */
export function run(main: () => void | Promise<void>): void {
  Promise.resolve().then(main).then(
    () => process.exit(Number(process.exitCode || 0)),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
