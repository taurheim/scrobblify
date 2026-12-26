/**
 * #250: the import kept only the text before the first `, ` of Spotify's
 * artist field, so `Black Country, New Road` was searched as `Black Country`
 * and landed on a different artist that already exists under that name.
 *
 * These cases pin the one thing the name must survive: a comma that is part of
 * the artist's name, not a separator the importer is allowed to cut at.
 */
import { artistNameForScrobble } from '@/shared/artist-name';

const cases: [string, string][] = [
  ['Black Country, New Road', 'Black Country, New Road'],
  ['Tyler, The Creator', 'Tyler, The Creator'],
  ['Crosby, Stills, Nash & Young', 'Crosby, Stills, Nash & Young'],
  ['Earth, Wind & Fire', 'Earth, Wind & Fire'],
  ['  Black Country, New Road  ', 'Black Country, New Road'],
  ['AC/DC', 'AC/DC'],
  ['', ''],
];

let failed = 0;
for (const [input, expected] of cases) {
  const got = artistNameForScrobble(input);
  if (got !== expected) {
    failed += 1;
    console.error(`  FAIL ${JSON.stringify(input)} -> ${JSON.stringify(got)}, wanted ${JSON.stringify(expected)}`);
  } else {
    console.log(`  ok   ${JSON.stringify(input)}`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} of ${cases.length} artist-name case(s) failed`);
  process.exit(1);
}
console.log(`\nartist-name: ${cases.length} case(s) passed`);
