import { run } from '../../../harness';

// Awaits a promise nothing will ever settle. With no timers or I/O left, Node
// empties its event loop and exits with code 0 before main() returns, unless
// the runner notices (#194).
async function main() {
  await new Promise<void>(() => {});
  console.log('ALL PASSED');
}

run(main);
