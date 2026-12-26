/**
 * The artist name a play is stored and matched under.
 *
 * Spotify's `master_metadata_album_artist_name` is one name, and a comma is
 * part of plenty of real ones (`Black Country, New Road`, `Tyler, The
 * Creator`). The import used to keep only the text before the first `, `, so
 * those plays were looked up as `Black Country` and scrobbled under whatever
 * Last.fm suggested for the truncated string (#250) — adding the comma back in
 * the export does not help, because Last.fm answers a search for the truncated
 * name with the artist that already exists under it.
 *
 * Nothing here guesses at multi-artist fields: an export field that really
 * lists two artists is not distinguishable from a name with a comma in it, and
 * trimming is the only transformation that cannot change which artist the
 * play belongs to.
 */
export function artistNameForScrobble(raw: string): string {
  return raw.trim();
}
