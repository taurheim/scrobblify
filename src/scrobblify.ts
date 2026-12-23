import Scrobble from '@/models/Scrobble';
import LastFm from '@/api/LastFm';
import SpotifyListen from '@/models/SpotifyListen';
import StringSimilarity from 'string-similarity';
import store from '@/store';
import { sameTrack, TRACK_MATCH_THRESHOLD } from '@/services/TrackMatching';

type DuplicateProgress = (message: string, pagesLoaded: number, totalPages: number) => void;

export const DUPLICATE_CONFLICT_BUFFER_MS = 3.5 * 60 * 1000;

/** What the duplicate filter needs to know about a play. */
interface CheckedPlay {
  track: string;
  artist: string;
  timeMs: number;
  reTagged: boolean;
}

export interface DuplicateMatch<T> {
  play: T;
  existing: Scrobble;
}

interface DuplicateMatchOptions {
  consumeMatches?: boolean;
  caseInsensitive?: boolean;
}

const UNKNOWN_PLACEHOLDERS = new Set(['unknown track', 'unknown artist']);

function isUnknownPlaceholder(value: string): boolean {
  return UNKNOWN_PLACEHOLDERS.has(value.trim().toLowerCase());
}

export default class Scrobblify {
  /*
    How much time around a given scrobble do we consider it a duplicate?
  */
  private MINUTES_TO_MS = 60000;

  private SECONDS_TO_MS = 1000;

  private DAYS_TO_MS = 86400000;

  private CONFLICT_BUFFER_TIME_MS = DUPLICATE_CONFLICT_BUFFER_MS;

  private RETROACTIVE_SCROBBLE_LIMIT_MS = 14 * this.DAYS_TO_MS;

  private retroactiveScrobbleLimitDate = (new Date()).getTime() - this.RETROACTIVE_SCROBBLE_LIMIT_MS;

  private lfmApi: LastFm;

  constructor(api: LastFm) {
    this.lfmApi = api;
  }

  public async isAlreadyScrobbled(proposedScrobble: Scrobble): Promise<boolean> {
    const checkFrom = new Date(proposedScrobble.timestamp.getTime() - this.CONFLICT_BUFFER_TIME_MS);
    const checkTo = new Date(proposedScrobble.timestamp.getTime() + this.CONFLICT_BUFFER_TIME_MS);

    const scrobbledPlays = await this.lfmApi.getPlaysInTimeRange(checkFrom, checkTo);

    const wasScrobbled = scrobbledPlays.some((scrobbledPlay: Scrobble) => (
      scrobbledPlay.artist === proposedScrobble.artist
      && StringSimilarity.compareTwoStrings(proposedScrobble.track, scrobbledPlay.track) > TRACK_MATCH_THRESHOLD
    ));

    return wasScrobbled;
  }

  /**
   * Bulk duplicate filter: fetches the user's entire Last.fm history for the
   * date range covered by the listens, then filters locally using the same
   * artist + track-name similarity logic as isAlreadyScrobbled.
   */
  public async filterDuplicates(
    listens: SpotifyListen[],
    onProgress?: DuplicateProgress,
    existingScrobbles?: Scrobble[],
    options: DuplicateMatchOptions = {},
  ): Promise<{
    unique: SpotifyListen[];
    duplicateCount: number;
    duplicateMatches: DuplicateMatch<SpotifyListen>[];
  }> {
    return this.dropAlreadyScrobbled(listens, (listen) => ({
      track: listen.trackName,
      artist: listen.artistName,
      timeMs: listen.listenDate.getTime(),
      reTagged: listen.reTagged,
    }), onProgress, existingScrobbles, options);
  }

  /**
   * The same filter for a queue that has already been chosen: the duplicate
   * check a signed-out user asked for, run once they have signed in. Keeps
   * the queue's order.
   */
  public async filterQueuedDuplicates(
    scrobbles: Scrobble[],
    onProgress?: DuplicateProgress,
  ): Promise<{ unique: Scrobble[], duplicateCount: number }> {
    return this.dropAlreadyScrobbled(scrobbles, (scrobble) => ({
      track: scrobble.track,
      artist: scrobble.artist,
      timeMs: scrobble.timestamp.getTime(),
      reTagged: scrobble.reTagged,
    }), onProgress);
  }

  private async dropAlreadyScrobbled<T>(
    plays: T[],
    describe: (play: T) => CheckedPlay,
    onProgress?: DuplicateProgress,
    existingScrobbles?: Scrobble[],
    options: DuplicateMatchOptions = {},
  ): Promise<{ unique: T[], duplicateCount: number, duplicateMatches: DuplicateMatch<T>[] }> {
    if (plays.length === 0) {
      return { unique: [], duplicateCount: 0, duplicateMatches: [] };
    }

    // Re-tagged plays carry provisional timestamps that are discarded and
    // re-allocated at send time, so matching them against real history compares
    // fiction against fact. Now that those timestamps are spread out rather
    // than collapsed onto a single instant, the comparison window spans hours
    // of genuine listening, and any import row whose fake second happens to
    // land near a real recent play of the same track would be silently dropped.
    //
    // Their true dates survive on `originalListenDate`, but checking against
    // those would mean fetching the user's entire Last.fm history back to the
    // start of the export — potentially years. So they are simply exempt.
    const described = plays.map(describe);
    const checkable = described.filter((play) => !play.reTagged);
    if (checkable.length === 0) {
      return { unique: plays, duplicateCount: 0, duplicateMatches: [] };
    }

    // Determine the date range of the Spotify data (with buffer).
    // Iterate rather than spreading into Math.min/Math.max, which overflows the
    // call stack for large histories (tens of thousands of listens).
    let minTimestamp = checkable[0].timeMs;
    let maxTimestamp = minTimestamp;
    for (const play of checkable) {
      const time = play.timeMs;
      if (time < minTimestamp) {
        minTimestamp = time;
      }
      if (time > maxTimestamp) {
        maxTimestamp = time;
      }
    }
    const minTime = minTimestamp - this.CONFLICT_BUFFER_TIME_MS;
    const maxTime = maxTimestamp + this.CONFLICT_BUFFER_TIME_MS;

    // Bulk-fetch all existing scrobbles in that range
    const history = existingScrobbles || await this.lfmApi.getAllScrobblesInRange(
      new Date(minTime),
      new Date(maxTime),
      (fetched, total) => {
        if (onProgress) {
          const totalPages = Math.ceil(total / 1000);
          const currentPage = Math.ceil(fetched / 1000);
          onProgress(
            `Fetching Last.fm history: ${fetched.toLocaleString()} of ${total.toLocaleString()} scrobbles...`,
            currentPage,
            totalPages,
          );
        }
      },
    );

    // Build a lookup index keyed by artist (lowercased) for fast matching
    const scrobblesByArtist = new Map<string, Scrobble[]>();
    for (const scrobble of history) {
      const key = scrobble.artist.toLowerCase();
      let list = scrobblesByArtist.get(key);
      if (!list) {
        list = [];
        scrobblesByArtist.set(key, list);
      }
      list.push(scrobble);
    }

    if (options.consumeMatches) {
      return this.matchDistinctHistory(plays, described, scrobblesByArtist, options);
    }

    // Filter locally
    let duplicateCount = 0;
    const duplicateMatches: DuplicateMatch<T>[] = [];
    const unique = plays.filter((_, i) => {
      const play = described[i];
      if (play.reTagged) {
        return true;
      }
      const artistKey = play.artist.toLowerCase();
      const candidates = scrobblesByArtist.get(artistKey);
      if (!candidates) {
        return true;
      }

      const listenTime = play.timeMs;
      const match = candidates.find((existing) => {
        const timeDiff = Math.abs(existing.timestamp.getTime() - listenTime);
        if (timeDiff > this.CONFLICT_BUFFER_TIME_MS) {
          return false;
        }
        return options.caseInsensitive
          ? sameTrack(play.artist, play.track, existing.artist, existing.track)
          : StringSimilarity.compareTwoStrings(play.track, existing.track) > TRACK_MATCH_THRESHOLD;
      });

      if (match) {
        duplicateCount++;
        duplicateMatches.push({ play: plays[i], existing: match });
      }
      return !match;
    });

    return { unique, duplicateCount, duplicateMatches };
  }

  private matchDistinctHistory<T>(
    plays: T[],
    described: CheckedPlay[],
    scrobblesByArtist: Map<string, Scrobble[]>,
    options: DuplicateMatchOptions,
  ): { unique: T[], duplicateCount: number, duplicateMatches: DuplicateMatch<T>[] } {
    scrobblesByArtist.forEach((list) => {
      list.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    });
    const owners = new Map<Scrobble, number>();
    const matches = new Map<number, Scrobble>();

    described.forEach((play, index) => {
      if (play.reTagged) { return; }
      const queue = [index];
      const seenPlays = new Set(queue);
      const seenHistory = new Set<Scrobble>();
      const parents = new Map<number, { play: number; history: Scrobble }>();
      let endPlay = -1;
      let endHistory: Scrobble | undefined;

      for (let cursor = 0; cursor < queue.length && !endHistory; cursor++) {
        const currentIndex = queue[cursor];
        const current = described[currentIndex];
        const candidates = scrobblesByArtist.get(current.artist.toLowerCase()) || [];
        const earliest = current.timeMs - this.CONFLICT_BUFFER_TIME_MS;
        const latest = current.timeMs + this.CONFLICT_BUFFER_TIME_MS;
        let low = 0;
        let high = candidates.length;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (candidates[middle].timestamp.getTime() < earliest) { low = middle + 1; } else { high = middle; }
        }
        for (let i = low; i < candidates.length; i++) {
          const existing = candidates[i];
          if (existing.timestamp.getTime() > latest) { break; }
          if (seenHistory.has(existing)) { continue; }
          const titleMatches = options.caseInsensitive
            ? sameTrack(current.artist, current.track, existing.artist, existing.track)
            : StringSimilarity.compareTwoStrings(current.track, existing.track) > TRACK_MATCH_THRESHOLD;
          if (!titleMatches) { continue; }
          seenHistory.add(existing);
          const owner = owners.get(existing);
          if (owner === undefined) {
            endPlay = currentIndex;
            endHistory = existing;
            break;
          }
          if (!seenPlays.has(owner)) {
            seenPlays.add(owner);
            parents.set(owner, { play: currentIndex, history: existing });
            queue.push(owner);
          }
        }
      }

      if (!endHistory) { return; }
      let assignedPlay = endPlay;
      let assignedHistory = endHistory;
      for (;;) {
        owners.set(assignedHistory, assignedPlay);
        matches.set(assignedPlay, assignedHistory);
        const parent = parents.get(assignedPlay);
        if (!parent) { break; }
        assignedPlay = parent.play;
        assignedHistory = parent.history;
      }
    });

    const unique: T[] = [];
    const duplicateMatches: DuplicateMatch<T>[] = [];
    plays.forEach((play, index) => {
      const existing = matches.get(index);
      if (existing) { duplicateMatches.push({ play, existing }); } else { unique.push(play); }
    });
    return { unique, duplicateCount: duplicateMatches.length, duplicateMatches };
  }

  /*
    Parses one Spotify history file. Rows that can't become a play (an artist
    or track that isn't text, a timestamp that isn't a date, or Spotify's
    Unknown Track / Unknown Artist placeholder pair) are skipped and counted
    rather than thrown: one odd row used to skip the whole file.
  */
  public parseSpotifyJson(jsonString: string): { listens: SpotifyListen[]; skippedRows: number } {
    // Strip a leading UTF-8 BOM (\uFEFF) and surrounding whitespace before
    // parsing. Some Spotify exports prepend a BOM, which makes JSON.parse fail
    // with "Unrecognized token ''" in Safari/WebKit (the BOM renders as blank).
    const cleaned = jsonString.replace(/^\uFEFF/, '').trim();
    const parsedJson: any[] = JSON.parse(cleaned);
    const asText = (value: unknown): string | null => {
      if (typeof value === 'string') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      return null;
    };
    const listens: SpotifyListen[] = [];
    let skippedRows = 0;
    parsedJson
      .filter((play) => play != null && play.master_metadata_track_name != null)
      .forEach((play) => {
        const trackName = asText(play.master_metadata_track_name);
        const artistName = play.master_metadata_album_artist_name == null
          ? ''
          : asText(play.master_metadata_album_artist_name);
        const listenDate = new Date(play.ts);
        if (trackName === null || artistName === null || Number.isNaN(listenDate.getTime())) {
          skippedRows++;
          return;
        }
        // Last.fm answers a scrobble for Spotify's Unknown Track / Unknown
        // Artist pair `accepted` and then keeps nothing (#190), so importing
        // them promises plays that can never appear. Only the pair is dropped:
        // a row that names one side may still be a real play, and losing a
        // real scrobble is the failure this filter exists to avoid.
        if (isUnknownPlaceholder(trackName) && isUnknownPlaceholder(artistName)) {
          skippedRows++;
          return;
        }
        listens.push(new SpotifyListen(
          artistName.split(', ')[0],
          trackName,
          listenDate,
          play.ms_played,
          asText(play.master_metadata_album_album_name) || '',
        ));
      });
    return { listens, skippedRows };
  }

  public spotifyJsonToListens(jsonString: string): SpotifyListen[] {
    return this.parseSpotifyJson(jsonString).listens;
  }

  public parseMultipleJsonFiles(jsonStrings: string[]): SpotifyListen[] {
    const allListens: SpotifyListen[] = jsonStrings
      .map((json) => this.spotifyJsonToListens(json))
      .reduce((acc, listens) => acc.concat(listens), []);

    return allListens.sort((a, b) => a.listenDate.getTime() - b.listenDate.getTime());
  }

  /*
    Spotify history includes all plays, regardless of how long the song is or how long
    you listened to it. Last.fm's policy on https://www.last.fm/api/scrobbling is much
    more strict. It states:

    A track should only be scrobbled when the following conditions have been met:
    - The track must be longer than 30 seconds.
    - And the track has been played for at least half its duration, or for 4 minutes (whichever occurs earlier.)

    Spotify tells us how long the user listened to the song so we can do this calculation.

    If 'assumeTrackLength' is enabled, we effectively ignore the second requirement by assuming the song is one
    minute long. This is not recommended but will speed up the uploads for users with a lot of songs to scrobble.
  */
  public async removeInvalidListens(
    listens: SpotifyListen[],
    progress: () => Promise<void>,
    assumeTrackLength: boolean,
  ): Promise<SpotifyListen[]> {
    const MINIMUM_LISTEN_PERCENT = 0.5;
    const MINIMUM_LISTEN_LENGTH_MS = 4 * this.MINUTES_TO_MS;
    const MINIMUM_TRACK_LENGTH_MS = 30 * this.SECONDS_TO_MS;
    const ASSUME_TRACK_LENGTH = 1 * this.MINUTES_TO_MS;

    let trackLengthsMs: number[];

    if (assumeTrackLength) {
      // Fast path: no API calls, just assume 1 minute per track
      trackLengthsMs = listens.map(() => ASSUME_TRACK_LENGTH);
    } else {
      // Slow path: fetch actual track durations from Last.fm
      trackLengthsMs = [];
      for (const listen of listens) {
        await progress();
        try {
          trackLengthsMs.push(await this.lfmApi.getTrackTimeMs(listen.trackName, listen.artistName));
        } catch (e) {
          trackLengthsMs.push(0);
        }
      }
    }

    return listens.filter((listen, i) => {
      const msListened: number = listen.msPlayed;
      let currentTrackDurationMs: number = trackLengthsMs[i];

      // If the track reports as being length 0 pretend it's 2 minutes long
      // This way if they've listened to more than a minute we count it.
      // It's better to err on the side of giving them the scrobble as it will help populate their
      // last.fm history
      //
      // `!(x > 0)` rather than `=== 0` on purpose: a missing or non-numeric
      // duration used to arrive here as NaN, and because every comparison
      // against NaN is false it slipped past this fallback *and* past the
      // minimum-length check, only to fail `msListened > NaN` at the end. The
      // play was thrown away — the exact opposite of the intent above.
      if (!(currentTrackDurationMs > 0)) {
        currentTrackDurationMs = 2 * this.MINUTES_TO_MS;
      }

      // Plays under the minimum are always invalid
      if (currentTrackDurationMs < MINIMUM_TRACK_LENGTH_MS) {
        if (process.env.NODE_ENV !== 'production') {
          console.log(`Invalid due track duration: ${listen.toString()}: ${currentTrackDurationMs / this.MINUTES_TO_MS}`);
        }
        return false;
      }

      let msListenedToBeValid = currentTrackDurationMs * MINIMUM_LISTEN_PERCENT;

      if (msListenedToBeValid > MINIMUM_LISTEN_LENGTH_MS) {
        msListenedToBeValid = MINIMUM_LISTEN_LENGTH_MS;
      }

      const isValid = msListened > msListenedToBeValid;

      if (!isValid) {
        const minutes = msListened / this.MINUTES_TO_MS;
        const total = msListenedToBeValid / this.MINUTES_TO_MS;
        if (process.env.NODE_ENV !== 'production') {
          console.log(`INVALID: ${listen.toString()} - Only listened to the track for ${minutes} of ${total} minutes`);
        }
      }

      return isValid;
    });
  }

  /*
    In addition, the last.fm scrobbling api only allows 14 days prior to be scrobbled:
    https://getsatisfaction.com/lastfm/topics/scrobbles-more-than-14-days
  */
  public removeOldListens(listens: SpotifyListen[]): SpotifyListen[] {
    return listens.filter((listen) => {
      const currentTrackStartedAt = listen.listenDate.getTime();
      return (currentTrackStartedAt > this.retroactiveScrobbleLimitDate);
    });
  }

  /*
    The 14 day limit can be circumvented by changing the listen date to a day within the last two weeks.

    Every listen must land on its own second. Last.fm keys a scrobble on
    (user, artist, track, timestamp), so giving every play the same timestamp —
    as this used to — silently collapses repeat listens of a track down to a
    single scrobble and throws the rest away.

    These dates are provisional. `reTagged` marks them so the scrobble loop can
    re-stamp each play against the clock at send time, which is what actually
    keeps a long-running or resumed import inside the 14-day window.
  */
  public reTagOldListens(listens: SpotifyListen[], newDate: Date): SpotifyListen[] {
    const endMs = newDate.getTime();
    const startMs = endMs - Math.max(0, listens.length - 1) * this.SECONDS_TO_MS;
    return listens.map((listen, i) => {
      // Mutated in place on purpose: SpotifyListen is a class, so cloning it
      // here would drop its prototype (and `originalListenDate`).
      /* eslint-disable no-param-reassign */
      listen.listenDate = new Date(startMs + i * this.SECONDS_TO_MS);
      listen.reTagged = true;
      /* eslint-enable no-param-reassign */
      return listen;
    });
  }
}
