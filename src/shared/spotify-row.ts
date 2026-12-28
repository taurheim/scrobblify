/**
 * Turns one row of Spotify's extended export into either a play the import can
 * send, a row it counts as a data problem, or a row Spotify itself could not
 * identify.
 *
 * The classification lives here, pure, because `src/scrobblify.ts` imports
 * `@/store` and the worker's tsconfig cannot resolve that alias — without this
 * split nothing in the worker's test runner could reach the placeholder guard,
 * and a regression there (send "Unknown Artist" rows again) would still show a
 * green suite (scrobblify#190, scrobblify#252).
 */
import { isPlaceholderPlay } from './placeholder-plays';

export type SpotifyRow =
  | { kind: 'ignored' }
  | { kind: 'skipped' }
  | { kind: 'placeholder' }
  | {
    kind: 'listen';
    artistName: string;
    trackName: string;
    listenDate: Date;
    msPlayed: number;
    albumName: string;
  };

function asText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function classifySpotifyRow(play: any): SpotifyRow {
  // A row with no track name at all is not a play — the export writes these for
  // podcast episodes. The import has always dropped them without counting them.
  if (play == null || play.master_metadata_track_name == null) return { kind: 'ignored' };

  const trackName = asText(play.master_metadata_track_name);
  const artistName = play.master_metadata_album_artist_name == null
    ? ''
    : asText(play.master_metadata_album_artist_name);
  const listenDate = new Date(play.ts);
  if (trackName === null || artistName === null || Number.isNaN(listenDate.getTime())) {
    return { kind: 'skipped' };
  }
  if (isPlaceholderPlay(artistName, trackName)) return { kind: 'placeholder' };

  return {
    kind: 'listen',
    // Spotify writes "Artist A, Artist B"; the scrobble is credited to the first.
    artistName: artistName.split(', ')[0],
    trackName,
    listenDate,
    msPlayed: play.ms_played,
    albumName: asText(play.master_metadata_album_album_name) || '',
  };
}

export interface ParsedPlay {
  artistName: string;
  trackName: string;
  listenDate: Date;
  msPlayed: number;
  albumName: string;
}

/**
 * The row loop the import and the Recover run both go through. Returns the
 * plays that survived plus the two counters the status page reports, so a
 * caller only has to wrap the plays in whatever model it uses.
 */
export function parseSpotifyRows(rows: any[]): {
  listens: ParsedPlay[];
  skippedRows: number;
  placeholderRows: number;
} {
  const listens: ParsedPlay[] = [];
  let skippedRows = 0;
  let placeholderRows = 0;
  rows.forEach((play) => {
    const row = classifySpotifyRow(play);
    if (row.kind === 'ignored') return;
    if (row.kind === 'skipped') {
      skippedRows++;
      return;
    }
    if (row.kind === 'placeholder') {
      placeholderRows++;
      return;
    }
    listens.push({
      artistName: row.artistName,
      trackName: row.trackName,
      listenDate: row.listenDate,
      msPlayed: row.msPlayed,
      albumName: row.albumName,
    });
  });
  return { listens, skippedRows, placeholderRows };
}
