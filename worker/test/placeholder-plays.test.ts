/**
 * Placeholder-row tests.
 *
 * Spotify's extended export writes "Unknown Artist" / "Unknown Track" for
 * plays it could not identify. Last.fm answers a scrobble for such a row as
 * accepted and never stores it (scrobblify#190 — on one production job all 24
 * plays missing from the profile were literally this pair), so the import
 * drops them now instead of sending them and counting them as done.
 *
 * The predicate is client code and the worker has the only unit runner, which
 * is why this lives here. It is tested against the strings the export actually
 * carries, including the near-misses that must survive: a real title that
 * merely contains the word "unknown" is not a placeholder.
 */
// Relative rather than the `@` alias: the worker's tsconfig has no paths
// mapping for `@` (esbuild does), and this file must typecheck under it.
import { isPlaceholderPlay } from '../../src/shared/placeholder-plays';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

console.log('\n-- the pair Spotify writes for an unidentified play is dropped --');
{
  check('Unknown Artist / Unknown Track', isPlaceholderPlay('Unknown Artist', 'Unknown Track'));
  check('mixed case', isPlaceholderPlay('unknown artist', 'unknown track'));
  check('stray padding and inner runs of whitespace', isPlaceholderPlay(' Unknown  Artist ', 'Unknown   Track'));
  check('track only', isPlaceholderPlay('Real Band', 'Unknown Track'));
  check('artist only', isPlaceholderPlay('Unknown Artist', 'Real Song'));
  check('empty artist still counts when the track is the placeholder', isPlaceholderPlay('', 'Unknown Track'));
}

console.log('\n-- real plays are kept --');
{
  check('ordinary play', !isPlaceholderPlay('Radiohead', 'Weird Fishes'));
  check('a track about the unknown', !isPlaceholderPlay('Boards of Canada', 'Unknown'));
  check('a band with unknown in its name', !isPlaceholderPlay('The Unknown Artist', 'Song'));
  check('a title that starts with the placeholder word', !isPlaceholderPlay('Band', 'Unknown Track (Live)'));
  check('the literal words in another order', !isPlaceholderPlay('Track', 'Unknown Artist'));
  check('empty fields are not placeholders', !isPlaceholderPlay('', ''));
  check('an empty artist with a real track is kept', !isPlaceholderPlay('', 'Real Song'));
}

console.log('');
if (failures > 0) {
  console.log(`placeholder-plays: ${failures} failure(s)`);
  process.exit(1);
}
console.log('placeholder-plays: all checks passed');
