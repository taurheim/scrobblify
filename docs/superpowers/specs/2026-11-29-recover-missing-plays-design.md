# Recover plays Last.fm dropped — design

## Problem

From 2026-06-24 until the daily-cap fix (#125, build 50, 2026-11-15) the app
sent up to 2,700 plays per UTC day. Last.fm stores at most 750 per day of the
scrobble's timestamp and answers the rest as accepted, so those plays were
discarded while saved progress recorded them as done. About 158 users who
finished an import lost an estimated ~977,000 plays between them (found by
reading their libraries day by day); others are mid-import with the same
over-count.

Saved progress can't say which plays were lost: `completedIndices` is a prefix
of the queue, and each resume saves only the remaining tracks, so sent plays
are no longer in the browser. Their re-dated timestamps were invented at send
time, so the library's dates can't be mapped back to export rows either. Names
can.

We want a page we can link these users to that estimates which plays are
missing from their Last.fm and helps send them, while minimizing re-sends.

## The page: `/recover`

A new route (`src/views/Recover.vue`) with a short explanation of what
happened and one primary action, **Find my missing plays**. Steps, all on this
page:

1. **Sign in** to Last.fm if not already. Uses `startSignIn` with a new
   `recover` intent (`src/services/SignInIntent.ts`), which returns to
   `/recover`. The intent follows the existing rules: taken once, only steers
   the sign-in it was recorded for, ignored after 60 minutes.
2. **Upload** the Spotify export. Reuses the existing ZIP classification and
   parsing (`classifyZip`, `parseSpotifyJson`, the per-file skip rules). A
   progress file or the "Account data" export gets the existing messages.
3. **Check** the library (below), with progress text "Checking your Last.fm
   track counts: X of Y…".
4. **Result** (below).

`/recover` sets no beta opt-in. Home gets no link to it; it is reached from
the messages we send (see "Getting users there").

## Finding what's missing

A pure module, `src/services/MissingPlays.ts` (no Vue, no network), with a
thin caller in the page.

**History sources.** Re-tagged plays were stamped at send time, so their
original Spotify dates cannot identify when they entered Last.fm. Compare
them against paginated all-time counts from `user.getTopTracks` instead of
downloading every library play. The request is signed for the authenticated
user; if it fails or cannot be fully paginated, fail the check rather than
guessing that plays are missing.

Plays within 14 days first use the timestamp duplicate check against the
relevant recent-history range, fetched through `LastFm.getAllScrobblesInRange`
and signed via `readRecentTracks`, so hidden profiles work for their owner
(#137). Recovery requires a complete, stable pagination response. Each
recent library play can match at most one export play, and those matches are
reserved from the all-time counts before matching anything else. Competing
recent matches can be reassigned so an earlier match does not unnecessarily
leave another already-stored play unmatched.

**Matching by count.** Scrobblify previously re-dated the entire export when
the old-play option was selected, so even an unmatched recent export play may
already be on Last.fm under a synthetic timestamp. Group all remaining export
plays by (artist, track), not only the old ones, and compare them with
all-time counts using the same normalisation and similarity rule as
`dropAlreadyScrobbled` (`src/scrobblify.ts`, coefficient 0.9). Share the
similarity helper rather than copy it. Allocate each library count at most
once, including across similar titles, and reassign earlier allocations when
that permits more matches. Keep the **newest** unmatched listens, since the
queue was sent oldest first.

Any existing Last.fm play of the same track counts as "already there",
including plays from before Scrobblify was used. This can undercount missing
plays when the user has independently scrobbled the same track, but avoids
resending duplicates.

**Output.** `{ missing: SpotifyListen[], exportPlays, libraryPlays }`, with
`missing` in chronological order. Old plays are flagged `reTagged`; recent
ones keep their real dates.

## Result

- **Nothing found**: "No missing plays found", noting that other listening
  can hide missing plays.
- **A shortfall**: "**N plays may be missing**", explaining that the exact
  missed listens cannot be identified, an estimate of the time at 700 a day
  (`ScrobbleEstimate`'s budget), and **Continue**. Different track names can
  also affect the estimate.

**Continue** stores the missing plays as the selection and opens `/scrobble`
on Choose (step 3) with all of them selected, as a fresh import with a new
`importId`. From there nothing is new: the large-history gate, the
confirmation dialog (server choice only for beta users, as for any import),
sending.

**Saved progress.** If this browser has saved progress, #102's prompt still
appears in the confirmation dialog. When the selection came from `/recover`,
the dialog adds: "This check may not include all tracks in your saved
progress." Neither the selected export nor the count-based estimate can
guarantee that the saved queue is included.

The page binds its estimate to the signed-in Last.fm account and session.
Changing accounts or signing out during the check, navigation or confirmation
invalidates the estimate and asks for another check. It reads the signed
all-time library total before and after the check, at Continue, and before and
after confirmation; a failed, malformed or changed total prevents sending.
The confirmation also re-reads saved progress before it opens and after it is
accepted, so newly saved or advanced progress is not silently replaced.

Before the first local send, the app checks the account and library total
once more while holding the browser's send lock. A changed account or total
returns to recovery; a failed or 15-second stalled read releases the lock and
offers a retry. Leaving the page while the lock or check is pending cancels
that attempt. A background handoff uses the confirmation check instead: the
browser cannot hold the local send lock across the worker's sign-in and send.

These checks do not make the estimate exact. An addition and deletion that
leave the same total, Last.fm indexing delays, or a change after the final
check can go undetected. Another device, external scrobbler or background
import can still change the library while recovery runs, so the page warns
against running another import at the same time.

## Getting users there

The link we send is **`https://savas.ca/scrobblify/recover`**. The
production router runs in history mode under `/scrobblify/`, and
`public/.htaccess`'s SPA fallback already serves `index.html` for it, so no
server change is needed. In dev's hash mode the same page is
`/#/recover`.

Rollout, in order:

1. Ship `/recover` and wait for the deploy.
2. Check `curl -I https://savas.ca/scrobblify/recover` answers 200
   `text/html`, open the link signed out, and go through it once with a real
   export.
3. Add the link to each message in the local `affected_users.md` as its own
   last line, keeping the message's wording unchanged:
   "Fix it yourself here: https://savas.ca/scrobblify/recover".
4. Send the messages by hand from Last.fm (it has no API for messages), a few
   at a time, largest losses first. Leave out the users flagged "Review
   before sending" until they are checked.
5. Watch `recover_viewed` → `recover_check_completed` →
   `recover_continue` → `scrobble_started` for those users, and
   `recover_check_failed`.

The messages must not go out before step 2: a link to a page that isn't
deployed yet opens a blank page: the router has no catch-all route
(src/router.ts).

## Errors

- Library unreadable (a refused signed read, network, Last.fm down): "We
  couldn't read your Last.fm library, so we can't tell what's missing. Try
  again later." with **Try again**. Never fall back to sending everything.
- Upload errors: the existing upload messages.
- Report a generic `recover.check` error rather than the original exception,
  which may contain Last.fm request parameters.

## Telemetry

All through `trackEvent` with the existing `app` tag:

| Event | Properties |
| --- | --- |
| `recover_viewed` | — |
| `recover_check_started` | `export_plays` |
| `recover_check_completed` | `export_plays`, `library_plays`, `missing`, `duration_ms` |
| `recover_check_failed` | `message` (normalised, no request params) |
| `recover_continue` | `missing` |

`sign_in_started` gains `intent: recover`. Add these to the funnel and error
tables in `AGENTS.md`.

## Testing

Playwright, with the stateful mock library (`tests/lastfmMock.js`):

- Preload the mock library with part of an export's re-dated plays; the page
  reports exactly the rest as missing.
- Paginate all-time track counts and reconcile old plays using their aggregate
  counts without downloading the full scrobble history.
- A library play with a differently-cased / autocorrected name still counts
  (no duplicate).
- Repeat plays: export has 5 of a track, library 2 → 3 missing.
- Recent exact-timestamp matches are subtracted before old-play counts are
  reconciled, so they are not counted twice.
- Empty charts are accepted; incomplete, repeated, inconsistent, or malformed
  pages and counts that cannot cover a recent match fail closed.
- The result describes an estimate rather than claiming exact per-listen
  knowledge or asserting that the whole export is present.
- Account changes, sign-out, changed library totals and unreadable or malformed
  totals invalidate or block the estimate, including around confirmation.
- Progress saved or advanced by another tab while confirmation is open is
  presented for the user's choice again.
- `hiddenProfile` while signed in reads fine; errors reading either history
  source show the failure and no Continue.
- Continue lands on Choose with N selected; with saved progress, the dialog
  shows the recover note.
- The sign-in round trip returns to `/recover`.
- Opening `/recover` directly (a fresh load, as from a message)
  renders the page, not a blank one.

## Out of scope

- Identifying affected users in-app (no build marker on saved progress).
- Always offering the server on `/recover` (decided against: normal beta
  rules apply).
- Fixing the over-counted `total_succeeded` in existing saved progress.
