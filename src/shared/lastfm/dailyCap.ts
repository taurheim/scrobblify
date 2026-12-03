/*
  Last.fm stores at most LASTFM_DAILY_CAP scrobbles per UTC calendar day, and the
  day is the one the *scrobble's timestamp* falls on, not the day it was sent.
  Everything past the cap is answered exactly like a stored play (accepted=1,
  ignored=0, no ignoredMessage) and then discarded, so nothing in the
  track.scrobble reply reveals it.

  Undocumented; measured from production telemetry against what users' Last.fm
  libraries actually hold (2026-11): every heavy import day stored exactly 750,
  the user's own listening on that day included, and a run whose re-tagged
  timestamps straddled UTC midnight stored 750 on each side. Last.fm announced
  the lower cap on 2026-06-24 without giving a number. Before that the app paced
  to ~2,700 per rolling 24h, so roughly 1,950 plays per heavy user per day were
  counted as scrobbled and never stored.

  Shared by the SPA and the background worker: both budget against the same
  day, so they must agree on its size and headroom.
*/

export const LASTFM_DAILY_CAP = 750;

// Left free on each day an import writes to, for the user's own listening. Their
// normal scrobbler (Spotify's integration, a desktop app) counts against the
// same cap, and anything it sends after the cap is full is silently lost too —
// so filling the day to 750 would cost them the rest of that day's real plays.
export const OWN_LISTENING_HEADROOM = 50;

/*
  How much an import sends into a day when the library can't be read at all
  (Last.fm error 33: the API key's owner has no Pro subscription, so every read
  is refused while scrobbling still works). Without a read nothing knows how
  much the user's own scrobbler has already put on the day, so the budget is
  counted from the import's own sends and stops further short than
  OWN_LISTENING_HEADROOM would.
*/
export const BLIND_DAILY_TARGET = 650;

/**
 * What a day counts as holding, for `importBudget`, when only this import's
 * own sends to it are known: those plus the extra margin, so that
 * `importBudget(blindUsage(sent))` is `BLIND_DAILY_TARGET - sent`.
 */
export function blindUsage(sentThatDay: number): number {
  return sentThatDay + (LASTFM_DAILY_CAP - OWN_LISTENING_HEADROOM - BLIND_DAILY_TARGET);
}

/*
  Plays an earlier run sent while Last.fm refused every read are taken as
  stored and never sent again: a re-dated play is the only kind a later check
  would re-send, and re-dated plays are always stamped on their send day, so
  this window covers every one of them. Checked against users' public
  libraries on 2026-12-02: everything sent from 2026-12-01 had landed. Applies
  only to plays restored from saved progress (a run that is itself blind counts
  its sends directly), and the window closes two weeks after the blind mode
  shipped, so pending plays from tabs on older builds are covered.
*/
export const READS_REFUSED_FROM_SEC = Date.UTC(2026, 11, 1) / 1000;
export const READS_REFUSED_ASSUME_UNTIL_SEC = Date.UTC(2026, 11, 17) / 1000;

/** A play sent with this timestamp went out while reads were refused. */
export function sentWhileReadsRefused(timestampSec: number): boolean {
  return timestampSec >= READS_REFUSED_FROM_SEC && timestampSec < READS_REFUSED_ASSUME_UNTIL_SEC;
}

/**
 * The worker's `state_reason` while a job waits for the next UTC day because
 * today's share is sent. The status page matches on it to say so.
 */
export const DAY_FULL_REASON = `Last.fm keeps at most ${LASTFM_DAILY_CAP} scrobbles a day and today's are used up. `
  + 'Scrobbling continues after midnight UTC.';

const SECONDS_PER_DAY = 24 * 60 * 60;

/** Unix seconds of the UTC midnight that starts the day containing `sec`. */
export function utcDayStartSec(sec: number): number {
  return Math.floor(sec / SECONDS_PER_DAY) * SECONDS_PER_DAY;
}

/** Unix seconds of the next UTC midnight after `sec`. */
export function nextUtcDayStartSec(sec: number): number {
  return utcDayStartSec(sec) + SECONDS_PER_DAY;
}

/**
 * How many more scrobbles an import may send into a day that already holds
 * `storedThatDay`. Never negative.
 */
export function importBudget(storedThatDay: number): number {
  return Math.max(0, LASTFM_DAILY_CAP - OWN_LISTENING_HEADROOM - storedThatDay);
}
