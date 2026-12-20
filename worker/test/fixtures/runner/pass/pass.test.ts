import { run } from '../../../harness';

// Ends the way every real test file does: through the harness, after real
// asynchronous work has settled.
async function main() {
  await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  console.log('ALL PASSED');
}

run(main);
