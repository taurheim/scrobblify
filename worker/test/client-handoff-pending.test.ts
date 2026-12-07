/**
 * #197: plays this browser sent but never confirmed (`pendingVerification`)
 * go to the worker with the handoff, pinned to the second they were sent with,
 * and come back on that second if the queue is taken back first.
 *
 * They sit inside `completedIndices`, and the queue is cleared once the
 * worker has it, so leaving them out of the upload lost every one Last.fm had
 * silently dropped. The upload is fed through the worker's own chunk parser
 * and timestamp assignment, so what is checked is the second the worker would
 * actually send.
 */
import './stubs/dom';
import { uploadListFromState, stateFromExport } from '@/services/BackgroundHandoff';
import type { ScrobbleState } from '@/services/StateManager';
import { parseChunk } from '../src/chunks';
import { assignTimestamps } from '../src/timestamps';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

const NOW = 1_800_000_000;
const DAY = 86400;
const PLACEHOLDER_MS = Date.UTC(2024, 0, 1);

function play(n: number, reTagged: boolean, timestampMs = PLACEHOLDER_MS) {
  return {
    track: `Track ${n}`, artist: `Artist ${n}`, album: '', timestamp: timestampMs, reTagged,
  };
}

function sent(n: number, sentTimestampSec: number, reTagged = true, timestampMs = PLACEHOLDER_MS) {
  return { ...play(n, reTagged, timestampMs), sentTimestampSec };
}

/** Plays 1-3 sent (2 and 3 never confirmed), plays 4-6 still to send. */
function stateWith(over: Partial<ScrobbleState> = {}): ScrobbleState {
  return {
    userName: 'listener',
    totalTracks: 6,
    completedIndices: [0, 1, 2],
    failedIndices: [],
    tracks: [1, 2, 3, 4, 5, 6].map((n) => play(n, true)),
    originalTotalTracks: 6,
    originalSucceededCount: 1,
    pendingVerification: [sent(3, NOW - 3600 + 1), sent(2, NOW - 3600)],
    sendTimestamps: [],
    ...over,
  };
}

/** The upload as the worker stores it: NDJSON, through its own parser. */
function asWorkerSees(state: ScrobbleState, nowSec = NOW) {
  const upload = uploadListFromState(state, nowSec);
  const ndjson = upload.map((t) => JSON.stringify(t)).join('\n');
  return parseChunk(new TextEncoder().encode(ndjson), upload.length);
}

function main() {
  console.log('\n-- unconfirmed plays are handed over, pinned to the second they were sent with --');
  {
    const tracks = asWorkerSees(stateWith());
    check('the two unconfirmed plays go with the four unsent ones', tracks.length === 5,
      tracks.map((t) => t.track));
    check('first, oldest second first',
      tracks[0].track === 'Track 2' && tracks[1].track === 'Track 3', tracks.map((t) => t.track));
    check('each on the exact second it was sent with',
      tracks[0].originalTimestampSec === NOW - 3600 && tracks[1].originalTimestampSec === NOW - 3599,
      tracks.slice(0, 2));
    check('as pins (re-tagged with a second), not as listen dates',
      tracks[0].reTagged === true && tracks[1].reTagged === true, tracks.slice(0, 2));
    check('a confirmed play is not handed over again',
      tracks.every((t) => t.track !== 'Track 1'), tracks.map((t) => t.track));
    check('the unsent plays still ask for a second', tracks.slice(2).every((t) => t.originalTimestampSec === 0),
      tracks.slice(2));
    check('derived identically twice, so the committed digest still describes the upload',
      JSON.stringify(uploadListFromState(stateWith(), NOW)) === JSON.stringify(uploadListFromState(stateWith(), NOW)));
  }

  console.log('\n-- the worker repeats them on that second, days later, and never another --');
  {
    const tracks = asWorkerSees(stateWith());
    const later = NOW + 3 * DAY;
    const { assigned } = assignTimestamps(tracks, later, 0, later - (later % DAY));
    const byTrack = new Map(assigned.map((a) => [a.track, a]));
    check('the first is sent on its own second',
      byTrack.get('Track 2')?.timestampSec === NOW - 3600, byTrack.get('Track 2'));
    check('and so is the second',
      byTrack.get('Track 3')?.timestampSec === NOW - 3599, byTrack.get('Track 3'));
    check('both as pinned retries, so a refusal is final rather than re-timed',
      byTrack.get('Track 2')?.pinnedRetry === true && byTrack.get('Track 3')?.pinnedRetry === true,
      assigned.slice(0, 2));
    check('the unsent plays get fresh seconds',
      ['Track 4', 'Track 5', 'Track 6'].every((n) => (byTrack.get(n)?.timestampSec ?? 0) > NOW),
      assigned.slice(2));
  }

  console.log('\n-- a real-dated play is pinned too, so the worker never re-dates it --');
  {
    // Sent with its real date 12 days ago. As a plain listen date, a worker
    // reaching it after day 13 would give it a fresh second: a duplicate if
    // the original landed.
    const realSec = NOW - 12 * DAY;
    const tracks = asWorkerSees(stateWith({
      pendingVerification: [sent(2, realSec, false, realSec * 1000)],
    }));
    check('it is a pin on its real second',
      tracks[0].track === 'Track 2' && tracks[0].originalTimestampSec === realSec && tracks[0].reTagged === true,
      tracks[0]);
    const later = NOW + 2 * DAY;
    const { assigned } = assignTimestamps(tracks, later, 0, later - (later % DAY));
    check('past the window, the worker still sends that second rather than another',
      assigned[0].timestampSec === realSec && assigned[0].pinnedRetry === true, assigned[0]);
  }

  console.log('\n-- a play Last.fm would no longer accept is not handed over --');
  {
    const tracks = asWorkerSees(stateWith({
      pendingVerification: [sent(2, NOW - 13 * DAY - 60), sent(3, NOW - 3600)],
    }));
    check('only the one still inside the window goes', tracks.filter((t) => t.reTagged && t.originalTimestampSec > 0)
      .map((t) => t.track).join() === 'Track 3', tracks);
  }

  console.log('\n-- two plays on one second: only one goes, so neither is re-dated --');
  {
    const tracks = asWorkerSees(stateWith({
      pendingVerification: [sent(2, NOW - 3600, false, (NOW - 3600) * 1000), sent(3, NOW - 3600, false, (NOW - 3600) * 1000)],
    }));
    const pins = tracks.filter((t) => t.originalTimestampSec === NOW - 3600);
    check('one pin on that second', pins.length === 1, tracks);
    const { assigned } = assignTimestamps(tracks, NOW + DAY, 0, NOW + DAY - ((NOW + DAY) % DAY));
    check('and no handed-over play is moved to another second',
      assigned.filter((a) => a.track === 'Track 2' || a.track === 'Track 3')
        .every((a) => a.timestampSec === NOW - 3600), assigned);
  }

  console.log('\n-- the head pin keeps its place, and its second --');
  {
    const tracks = asWorkerSees(stateWith({
      pendingReTagTimestampSec: NOW - 3600,
      pendingVerification: [sent(2, NOW - 3600), sent(3, NOW - 3500)],
    }));
    check('the head track goes first, pinned',
      tracks[0].track === 'Track 4' && tracks[0].originalTimestampSec === NOW - 3600, tracks[0]);
    check('an unconfirmed play on the same second is not handed over',
      tracks.every((t) => t.track !== 'Track 2'), tracks.map((t) => t.track));
    check('the other follows it', tracks[1].track === 'Track 3' && tracks[1].originalTimestampSec === NOW - 3500,
      tracks[1]);
  }

  console.log('\n-- taken back before the worker sent them, each comes back on its own second --');
  {
    /*
      What the worker's export emits for a pin it hasn't sent: the pinned
      second, still re-tagged, called out with `pendingRetry`
      (worker/src/api.ts). Two used to make `stateFromExport` keep neither
      pin and hand both back as ordinary re-tags, which take fresh seconds.
    */
    const pin = (n: number, sec: number) => ({
      artist: `Artist ${n}`, track: `Track ${n}`, album: '', timestamp: sec * 1000, reTagged: true, pendingRetry: true,
    });
    const unsent = (n: number) => ({
      artist: `Artist ${n}`, track: `Track ${n}`, album: '', timestamp: Date.now(), reTagged: true,
    });
    const exported = {
      usedRanges: [],
      usedRangesIncomplete: false,
      usedRangesFloorSec: 0,
      scrobbledByServer: 0,
      failures: [],
      state: {
        totalTracks: 5,
        completedIndices: [],
        failedIndices: [],
        tracks: [pin(2, NOW - 3600), pin(3, NOW - 3599), unsent(4), unsent(5), unsent(6)],
      },
    };
    const restored = stateFromExport(exported, 'listener', 6);
    const back = (restored && restored.tracks) || [];
    check('both are restored, first', back.length === 5
      && back[0].track === 'Track 2' && back[1].track === 'Track 3', back.map((t) => t.track));
    check('each on its exact second',
      back[0].timestamp === (NOW - 3600) * 1000 && back[1].timestamp === (NOW - 3599) * 1000,
      back.slice(0, 2));
    check('as dated plays, which the send loop never re-times',
      back[0].reTagged === false && back[1].reTagged === false, back.slice(0, 2));
    check('no single head pin is guessed at', !restored || !restored.pendingReTagTimestampSec,
      restored && restored.pendingReTagTimestampSec);
    check('the unsent plays are still re-tags', back.slice(2).every((t) => t.reTagged === true), back.slice(2));
  }

  if (failures > 0) {
    console.log(`\n${failures} FAILURES`);
    process.exit(1);
  }
  console.log('\nALL PASSED');
}

main();
