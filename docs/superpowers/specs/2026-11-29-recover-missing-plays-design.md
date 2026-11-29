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

We want a page we can link these users to that finds the plays missing from
their Last.fm and sends them, without re-sending the ones already there.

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
3. **Check** the library (below), with progress text "Reading your Last.fm
   history: X of Y…".
4. **Result** (below).

`/recover` sets no beta opt-in. Home gets no link to it; it is reached from
the messages we send (see "Getting users there").

## Finding what's missing

A pure module, `src/services/MissingPlays.ts` (no Vue, no network), with a
thin caller in the page.

**Window.** Re-dated plays were stamped at send time, which is always after
the export was made, so the library is read from the export's newest listen
(minus `CONFLICT_BUFFER_TIME_MS`) to now, with the existing paginated
`LastFm.getAllScrobblesInRange` (signed via `readRecentTracks`, so hidden
profiles work for their owner, #137).

**Matching re-dated plays — by count.** Group the export's plays that would be
re-dated (older than the 14-day window) by (artist, track). Count library
plays in the window per (artist, track), matching names with the same
normalisation and similarity rule as `dropAlreadyScrobbled`
(`src/scrobblify.ts`, coefficient 0.9), so Last.fm's autocorrections still
match. For each group, missing = max(0, export count − library count); keep
the **newest** that many export plays and drop the oldest, since the queue
was sent oldest first. Share the similarity helper rather than copy it.

The user's own listening in the window counts as "already there", so the
result can only undercount, never duplicate.

**Plays keeping their real date** (within 14 days) go through the existing
timestamp check (`filterDuplicates`), unchanged.

**Output.** `{ missing: SpotifyListen[], exportPlays, libraryPlays }`, with
`missing` in export order and the existing `reTagged` flags.

## Result

- **Nothing missing**: "Everything from this export is on Last.fm."
- **Some missing**: "**N plays from this export aren't on your Last.fm.**
  About M days at 700 a day." (`ScrobbleEstimate`'s budget) and **Continue**.

**Continue** stores the missing plays as the selection and opens `/scrobble`
on Choose (step 3) with all of them selected, as a fresh import with a new
`importId`. From there nothing is new: the large-history gate, the
confirmation dialog (server choice only for beta users, as for any import),
sending.

**Saved progress.** If this browser has saved progress, #102's prompt still
appears in the confirmation dialog. When the selection came from `/recover`,
the dialog adds: "These N plays already include anything your saved progress
hadn't sent yet, so choose Start over." (The missing set covers both dropped
and never-sent plays from the same export.)

## Getting users there

The link we send is **`https://savas.ca/scrobblify/recover?ref=lastfm`**. The
production router runs in history mode under `/scrobblify/`, and
`public/.htaccess`'s SPA fallback already serves `index.html` for it, so no
server change is needed. In dev's hash mode the same page is
`/#/recover`.

`ref` is read once on mount and sent as `source` on `recover_viewed` (`lastfm`
for the messages, `direct` when absent), so replies to the messages can be
told apart from people who find the URL. The `before_send` sanitizer strips
the query from `$current_url` as usual; `source` is our own property and
carries no secret.

Rollout, in order:

1. Ship `/recover` and wait for the deploy.
2. Check `curl -I https://savas.ca/scrobblify/recover` answers 200
   `text/html`, open the link signed out, and go through it once with a real
   export.
3. Add the link to each message in the local `affected_users.md` as its own
   last line, keeping the message's wording unchanged:
   "Fix it yourself here: https://savas.ca/scrobblify/recover?ref=lastfm".
4. Send the messages by hand from Last.fm (it has no API for messages), a few
   at a time, largest losses first. Leave out the users flagged "Review
   before sending" until they are checked.
5. Watch `recover_viewed` (`source: lastfm`) → `recover_check_completed` →
   `recover_continue` → `scrobble_started` for those users, and
   `recover_check_failed`.

The messages must not go out before step 2: a link to a page that isn't
deployed yet opens a blank page: the router has no catch-all route
(src/router.ts).

## Errors

- Library unreadable (error 17 when unsigned, network, Last.fm down): "We
  couldn't read your Last.fm history, so we can't tell what's missing. Try
  again later." with **Try again**. Never fall back to sending everything.
- Upload errors: the existing upload messages.
- `trackError('recover.check', e)` for check failures.

## Telemetry

All through `trackEvent` with the existing `app` tag:

| Event | Properties |
| --- | --- |
| `recover_viewed` | `source` (`lastfm` / `direct`) |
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
- A library play with a differently-cased / autocorrected name still counts
  (no duplicate).
- Repeat plays: export has 5 of a track, library 2 → 3 missing.
- `hiddenProfile` while signed in reads fine; `recentTracksError` shows the
  failure and no Continue.
- Continue lands on Choose with N selected; with saved progress, the dialog
  shows the recover note.
- The sign-in round trip returns to `/recover`.
- Opening `/recover?ref=lastfm` directly (a fresh load, as from a message)
  renders the page, not a blank one.

## Out of scope

- Identifying affected users in-app (no build marker on saved progress).
- Always offering the server on `/recover` (decided against: normal beta
  rules apply).
- Fixing the over-counted `total_succeeded` in existing saved progress.
