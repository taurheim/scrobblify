/**
 * Row classification for the Spotify import (scrobblify#252).
 *
 * `src/scrobblify.ts` imports `@/store`, so the worker's tsconfig cannot load it
 * and no test could reach the guard that drops placeholder rows — deleting that
 * guard kept the whole suite green. The loop now lives in
 * `src/shared/spotify-row.ts`, which this file drives with the row shapes the
 * export actually writes.
 *
 * Relative import rather than the `@` alias: this file has to typecheck under
 * the worker's tsconfig, which has no `paths` mapping for `@`.
 */
import { classifySpotifyRow, parseSpotifyRows } from '../../src/shared/spotify-row';

let failures = 0;
function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    ts: '2026-01-02T03:04:05Z',
    master_metadata_track_name: 'Weird Fishes',
    master_metadata_album_artist_name: 'Radiohead',
    master_metadata_album_album_name: 'In Rainbows',
    ms_played: 240000,
    ...overrides,
  };
}

console.log('\n-- a placeholder row never becomes a play --');
{
  const onlyPlaceholder = [row({
    master_metadata_album_artist_name: 'Unknown Artist',
    master_metadata_track_name: 'Unknown Track',
  })];
  const parsed = parseSpotifyRows(onlyPlaceholder);
  check('listens is empty', parsed.listens.length === 0, parsed.listens);
  check('placeholderRows is 1', parsed.placeholderRows === 1, parsed.placeholderRows);
  check('skippedRows stays 0', parsed.skippedRows === 0, parsed.skippedRows);
  check('classification is placeholder',
    classifySpotifyRow(onlyPlaceholder[0]).kind === 'placeholder');
  check('artist-only placeholder is dropped',
    parseSpotifyRows([row({ master_metadata_album_artist_name: 'Unknown Artist' })]).placeholderRows === 1);
  check('track-only placeholder is dropped',
    parseSpotifyRows([row({ master_metadata_track_name: 'Unknown Track' })]).placeholderRows === 1);
}

console.log('\n-- a real play still comes through whole --');
{
  const parsed = parseSpotifyRows([row()]);
  const play = parsed.listens[0];
  check('one listen', parsed.listens.length === 1 && parsed.placeholderRows === 0);
  check('artist', play.artistName === 'Radiohead', play);
  check('track', play.trackName === 'Weird Fishes', play);
  check('album', play.albumName === 'In Rainbows', play);
  check('date', play.listenDate.toISOString() === '2026-01-02T03:04:05.000Z', play.listenDate);
  check('ms_played', play.msPlayed === 240000, play.msPlayed);
}

console.log('\n-- the artists field keeps only the first credited artist --');
{
  const parsed = parseSpotifyRows([row({ master_metadata_album_artist_name: 'Artist A, Artist B' })]);
  check('first artist only', parsed.listens[0].artistName === 'Artist A', parsed.listens[0].artistName);
}

console.log('\n-- rows that are a data problem, not a placeholder --');
{
  const parsed = parseSpotifyRows([
    row({ ts: 'not a date' }),
    row({ master_metadata_track_name: { nested: true } }),
    row({ master_metadata_album_artist_name: true }),
  ]);
  check('three skipped', parsed.skippedRows === 3, parsed.skippedRows);
  check('none leaked into listens', parsed.listens.length === 0);
  check('none counted as placeholders', parsed.placeholderRows === 0);
  check('a missing artist is an empty string, not a skip',
    parseSpotifyRows([row({ master_metadata_album_artist_name: null })]).listens[0].artistName === '');
  check('a numeric track name is text',
    parseSpotifyRows([row({ master_metadata_track_name: 1999 })]).listens[0].trackName === '1999');
}

console.log('\n-- rows with no track name are dropped without a counter --');
{
  const parsed = parseSpotifyRows([
    row({ master_metadata_track_name: null }),
    null,
    undefined,
  ]);
  check('nothing listened to', parsed.listens.length === 0);
  check('skippedRows 0', parsed.skippedRows === 0, parsed.skippedRows);
  check('placeholderRows 0', parsed.placeholderRows === 0, parsed.placeholderRows);
}

console.log('\n-- counters add up across a mixed file --');
{
  const parsed = parseSpotifyRows([
    row(),
    row({ master_metadata_album_artist_name: 'Unknown Artist' }),
    row({ ts: 'nope' }),
    row({ master_metadata_track_name: null }),
    row({ master_metadata_track_name: 'Unknown Track' }),
    row({ master_metadata_track_name: 'Daydreaming' }),
  ]);
  check('two real plays', parsed.listens.length === 2, parsed.listens.length);
  check('two placeholders', parsed.placeholderRows === 2, parsed.placeholderRows);
  check('one skip', parsed.skippedRows === 1, parsed.skippedRows);
}

console.log('');
if (failures > 0) {
  console.log(`spotify-row-classification: ${failures} failure(s)`);
  process.exit(1);
}
console.log('spotify-row-classification: all checks passed');
