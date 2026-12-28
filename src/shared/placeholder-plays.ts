/**
 * Rows Spotify's extended export writes when it could not identify a play: the
 * artist field holds "Unknown Artist", the track field "Unknown Track", or
 * both.
 *
 * They are not plays anyone can scrobble. Last.fm answers a scrobble for such
 * a row as accepted and then never stores it (scrobblify#190: on one
 * production job all 24 plays missing from the profile were literally this
 * pair), so importing them inflates "ready to scrobble" and leaves the status
 * page counting progress for plays that will never appear on the profile.
 */
export const PLACEHOLDER_ARTIST = 'Unknown Artist';
export const PLACEHOLDER_TRACK = 'Unknown Track';

function normalise(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * True for a row Spotify marked as unidentified. Either field matching is
 * enough: a play whose artist is "Unknown Artist" cannot be attributed, and a
 * play whose title is "Unknown Track" has no title to scrobble.
 */
export function isPlaceholderPlay(artist: string, track: string): boolean {
  return normalise(track) === normalise(PLACEHOLDER_TRACK)
    || normalise(artist) === normalise(PLACEHOLDER_ARTIST);
}
