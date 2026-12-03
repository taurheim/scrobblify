import Scrobble from '@/models/Scrobble';
import { LibraryTrackCount } from '@/models/LibraryTrackCount';
// The wire protocol lives in `src/shared` because the background scrobbling
// worker runs the exact same signing and response parsing on Cloudflare
// Workers. Anything here that describes how Last.fm behaves belongs there, not
// in this class — if the two ever disagree, one of them silently corrupts a
// user's history.
import * as protocol from '@/shared/lastfm/protocol';
import NotAuthenticatedError from '@/api/NotAuthenticatedError';

const LFM_AUTH_CALLBACK = 'https://savas.ca/scrobblify/scrobble';
// Overridable so `npm run dev:mock` can send the authorise link to the dev
// server's mock instead of Last.fm, which makes sign-in clickable end to end
// without a real account. `undefined` in a production build — see vue.config.js.
const LFM_AUTH_BASE = process.env.VUE_APP_LASTFM_AUTH_BASE || 'https://www.last.fm/api/auth/';

interface PageMetadata {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
}

function nonnegativeInteger(value: unknown): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) {
    return NaN;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : NaN;
}

function paginationMetadata(attr: any, requestedPage: number): PageMetadata {
  const page = nonnegativeInteger(attr && attr.page);
  const perPage = nonnegativeInteger(attr && attr.perPage);
  const total = nonnegativeInteger(attr && attr.total);
  const totalPages = nonnegativeInteger(attr && attr.totalPages);
  if (![page, perPage, total, totalPages].every(Number.isSafeInteger)
    || page !== requestedPage || perPage < 1
    || (total === 0 ? totalPages > 1 : totalPages !== Math.ceil(total / perPage))
    || requestedPage > Math.max(totalPages, 1)) {
    throw new Error('Last.fm returned invalid pagination.');
  }
  return {
    page, perPage, total, totalPages,
  };
}

function samePagination(first: PageMetadata, next: PageMetadata): boolean {
  return first.perPage === next.perPage && first.total === next.total
    && first.totalPages === next.totalPages;
}

function rowsFrom(raw: any): any[] {
  if (Array.isArray(raw)) { return raw; }
  return raw == null ? [] : [raw];
}

/** Outcome of a single track.scrobble call, as reported by Last.fm itself. */
export interface ScrobbleResult {
  accepted: number;
  ignored: number;
  /** 0 when accepted. See LastFm.describeIgnoreCode for the rest. */
  ignoredCode: number;
  ignoredMessage: string;
}

export default class LastFm {
  // Overridable so `npm run dev:mock` can point the client at the dev server's
  // mock middleware instead of the real API (see vue.config.js). VUE_APP_* is
  // inlined by webpack at build time and is `undefined` in a production build,
  // so the shipped bundle always talks to Last.fm itself.
  private API_BASE_URL = process.env.VUE_APP_LASTFM_API_BASE || 'https://ws.audioscrobbler.com/2.0/';

  private API_RATE_BUFFER_MS = 250;

  // Track durations are immutable, but a Spotify export is mostly *repeat*
  // plays — the whole point of the app. Looking a track up once per play rather
  // than once per distinct track multiplied every validation run by the user's
  // average play count, at 250ms of enforced rate buffer each.
  private trackDurationCache = new Map<string, number>();

  // NOTE: Last.fm auth tokens are single-use (consumed by auth.getSession), so
  // we deliberately do not persist them. Only the resulting session key is stored.
  private USER_AUTH_TOKEN_LOCALSTORAGE_KEY_LEGACY = 'scrobblifyLfmAuthToken';

  private USER_AUTH_KEY_LOCALSTORAGE_KEY = 'scrobblifyLfmAuthKey';

  private USER_NAME_LOCALSTORAGE_KEY = 'scrobblifyLfmUserName';

  // Records the single-use auth token we've already begun exchanging so that a
  // reload / component re-mount / duplicate load during the in-flight
  // auth.getSession call never re-submits the same token. Kept in
  // sessionStorage (per-tab, cleared when the tab closes) because a token only
  // needs to be exchanged once within a single browsing session.
  private ATTEMPTED_AUTH_TOKEN_SESSIONSTORAGE_KEY = 'scrobblifyLfmAttemptedAuthToken';

  private userAuthKey: string | null = null;

  private userAuthToken: string | null = null;

  private userName: string | null = null;

  constructor(
    private lfmApiKey: string,
    private lfmSharedSecret: string,
  ) {
  }

  public async init(queryParams: any) {
    // Clean up any legacy persisted auth token from older versions; tokens are single-use.
    localStorage.removeItem(this.USER_AUTH_TOKEN_LOCALSTORAGE_KEY_LEGACY);

    this.loadStoredUser();
    // Auth token is single-use and only valid for ~60 minutes; always take the
    // fresh value from the URL query (returned by Last.fm's auth callback).
    this.userAuthToken = queryParams.token || null;

    // A fresh token means the user has just been through Last.fm's authorize
    // page, so it is exchanged even when a session key is already stored. That
    // stored key may be exactly why they came back: Last.fm can invalidate one
    // (error 9) while the user is away, and skipping the exchange here threw
    // the new token away and kept the dead key, so re-authorizing never helped.
    const hadStoredSession = this.isAuthenticated();
    if (this.userAuthToken) {
      // Guard against exchanging the same single-use token twice. Last.fm
      // consumes the token on auth.getSession and rejects any re-use with
      // error 4 "Unauthorized Token - This token has not been issued". A reload
      // or component re-mount while the first exchange is still in flight (slow
      // network, impatient refresh, browser restoring the callback URL, etc.)
      // would otherwise re-submit the already-consumed token. Marking the token
      // *before* the network call closes that window.
      if (sessionStorage.getItem(this.ATTEMPTED_AUTH_TOKEN_SESSIONSTORAGE_KEY) === this.userAuthToken) {
        this.userAuthToken = null;
        return;
      }
      sessionStorage.setItem(this.ATTEMPTED_AUTH_TOKEN_SESSIONSTORAGE_KEY, this.userAuthToken);

      try {
        const response = await this.getSession();
        this.setUserName(response.name);
        this.setUserAuthKey(response.key);
      } catch (e) {
        // A pure network failure means the request never reached Last.fm, so
        // the token was not consumed and remains valid for a retry. Clear the
        // marker so a subsequent attempt (e.g. after reconnecting) can proceed.
        if (LastFm.isNetworkError(e)) {
          sessionStorage.removeItem(this.ATTEMPTED_AUTH_TOKEN_SESSIONSTORAGE_KEY);
        }
        // A stale or reused callback link must not log out a session that may
        // still work. If the stored key is dead too, the first scrobble
        // reports it and sends the user back here.
        if (hadStoredSession) {
          return;
        }
        throw e;
      } finally {
        // Token is consumed by auth.getSession (success or failure); discard it
        // so a retry doesn't reuse a dead token.
        this.userAuthToken = null;
      }
    }
  }

  /** Picks up the session key and username a previous visit stored. */
  public loadStoredUser() {
    this.setUserAuthKey(localStorage.getItem(this.USER_AUTH_KEY_LOCALSTORAGE_KEY));
    this.setUserName(localStorage.getItem(this.USER_NAME_LOCALSTORAGE_KEY));
  }

  /** Refresh both values, including a sign-out in another tab. */
  public reloadStoredSession() {
    const key = localStorage.getItem(this.USER_AUTH_KEY_LOCALSTORAGE_KEY);
    const name = localStorage.getItem(this.USER_NAME_LOCALSTORAGE_KEY);
    this.userAuthKey = key || null;
    this.userName = name || null;
  }

  /** A recovery result is usable only with the session that checked it. */
  public matchesStoredSession(userName: string): boolean {
    try {
      const storedName = localStorage.getItem(this.USER_NAME_LOCALSTORAGE_KEY);
      const storedKey = localStorage.getItem(this.USER_AUTH_KEY_LOCALSTORAGE_KEY);
      return !!userName && !!this.userName && !!this.userAuthKey
        && !!storedName && storedName.toLowerCase() === userName.toLowerCase()
        && this.userName.toLowerCase() === userName.toLowerCase()
        && storedKey === this.userAuthKey;
    } catch {
      return false;
    }
  }

  /*
    Persist these values across sessions
  */
  public setUserAuthKey(authKey: string | null) {
    if (!authKey) {
      return;
    }
    localStorage.setItem(this.USER_AUTH_KEY_LOCALSTORAGE_KEY, authKey);
    this.userAuthKey = authKey;
  }

  public setUserAuthToken(authToken: string | null) {
    // Auth tokens are single-use and intentionally not persisted to localStorage.
    this.userAuthToken = authToken || null;
  }

  public setUserName(userName: string | null) {
    if (!userName) {
      return;
    }
    localStorage.setItem(this.USER_NAME_LOCALSTORAGE_KEY, userName);
    this.userName = userName;
  }

  public getUserName() {
    return this.userName;
  }

  /**
   * Forget a session key Last.fm has rejected, so the next visit asks the user
   * to sign in instead of failing with it again. The username is kept: saved
   * progress and the rate-limit window are both keyed by it.
   */
  public clearSessionKey() {
    this.userAuthKey = null;
    localStorage.removeItem(this.USER_AUTH_KEY_LOCALSTORAGE_KEY);
  }

  public getAuthorizeUrl(): string {
    return `${LFM_AUTH_BASE}?api_key=${this.lfmApiKey}&cb=${LFM_AUTH_CALLBACK}`;
  }

  public clearUser() {
    this.userAuthKey = null;
    this.userAuthToken = null;
    this.userName = null;
    localStorage.removeItem(this.USER_AUTH_KEY_LOCALSTORAGE_KEY);
    localStorage.removeItem(this.USER_AUTH_TOKEN_LOCALSTORAGE_KEY_LEGACY);
    localStorage.removeItem(this.USER_NAME_LOCALSTORAGE_KEY);
  }

  public isAuthenticated(): boolean {
    // A user is authenticated when we have a session key + username. The auth
    // token is only used once during the initial getSession exchange and is
    // not required (or valid) afterwards.
    return (this.userAuthKey !== null && this.userName !== null);
  }

  public async getPlaysInTimeRange(from: Date, to: Date): Promise<Scrobble[]> {
    if (this.userName === null) {
      throw new Error('Couldn\'t find username');
    }

    const requestParams: {[key: string]: string} = {
      method: 'user.getrecenttracks',
      user: this.userName,
      from: LastFm.dateToSecondsString(from, 'floor'),
      to: LastFm.dateToSecondsString(to, 'ceil'),
    };
    const response = await this.readRecentTracks(requestParams);
    const tracks = response.recenttracks.track;
    if (!Array.isArray(tracks)) {
      return [];
    }
    return tracks
      .filter((track: any) => track.date)
      .map((track: any) => this.trackToScrobble(track));
  }

  /**
   * Every completed scrobble in a second-range, paginated to completion.
   *
   * Distinct from `getPlaysInTimeRange`, which takes one page and is used
   * where a miss only costs a redundant send. Callers of this one draw a
   * conclusion from *absence* — "nothing is stored at this second, so our
   * request never landed" — and a truncated page is indistinguishable from an
   * empty window, so it must say when it could not see the whole thing.
   *
   * Last.fm caps `limit` at 200 whatever is asked for, and `from`/`to` are
   * exclusive, so callers widen by a second on each side. Walks backwards
   * using the oldest timestamp seen rather than `page`, which shifts under a
   * concurrent scrobble.
   */
  public async getPlaysInSecondsWindow(
    fromSec: number,
    toSec: number,
    maxPages = 5,
  ): Promise<{ plays: { artist: string; track: string; timestampSec: number }[];
    complete: boolean; }> {
    if (this.userName === null) {
      throw new Error('Couldn\'t find username');
    }
    const PAGE = 200;
    const plays: { artist: string; track: string; timestampSec: number }[] = [];
    let to = toSec;
    for (let page = 0; page < maxPages; page += 1) {
      const requestParams: {[key: string]: string} = {
        method: 'user.getrecenttracks',
        user: this.userName,
        from: String(fromSec),
        to: String(to),
        limit: String(PAGE),
      };
      // eslint-disable-next-line no-await-in-loop
      const response = await this.readRecentTracks(requestParams);
      let tracks = response && response.recenttracks && response.recenttracks.track;
      if (tracks && !Array.isArray(tracks)) {
        tracks = [tracks];
      }
      if (!Array.isArray(tracks)) {
        return { plays, complete: true };
      }
      const rows = tracks
        // A now-playing entry carries no date and is not a completed scrobble.
        .filter((t: any) => t && t.date && t.date.uts)
        .map((t: any) => ({
          artist: (t.artist && (t.artist['#text'] || t.artist.name)) || '',
          track: t.name || '',
          timestampSec: Number(t.date.uts),
        }));
      plays.push(...rows);
      if (tracks.length < PAGE) {
        return { plays, complete: true };
      }
      const oldest = Math.min(...rows.map((r) => r.timestampSec));
      if (!Number.isFinite(oldest) || oldest <= fromSec + 1) {
        return { plays, complete: true };
      }
      to = oldest;
    }
    return { plays, complete: false };
  }

  /**
   * Fetch all scrobbles in a date range using paginated bulk requests.
   * Uses limit=1000 per page for maximum efficiency.
   * @param onProgress called with (fetchedSoFar, total) after each page
   */
  public async getAllScrobblesInRange(
    from: Date,
    to: Date,
    onProgress?: (fetched: number, total: number) => void,
    options?: { requireComplete?: boolean },
  ): Promise<Scrobble[]> {
    if (this.userName === null) {
      throw new Error('Couldn\'t find username');
    }

    const PAGE_SIZE = 1000;
    const allScrobbles: Scrobble[] = [];
    const seen = new Set<string>();
    let firstMetadata: PageMetadata | null = null;
    let totalPages = 0;
    let total = 0;
    const requestPage = (page: number) => this.readRecentTracks({
      method: 'user.getrecenttracks',
      user: this.userName as string,
      from: LastFm.dateToSecondsString(from, 'floor'),
      to: LastFm.dateToSecondsString(to, 'ceil'),
      limit: PAGE_SIZE.toString(),
      page: String(page),
    });
    const addPage = (response: any, page: number) => {
      const recentTracks = response && response.recenttracks;
      if (!recentTracks) { throw new Error('Last.fm returned invalid recent history.'); }
      const attr = recentTracks['@attr'];
      if (options?.requireComplete) {
        const metadata = paginationMetadata(attr, page);
        if (firstMetadata && !samePagination(firstMetadata, metadata)) {
          throw new Error('Last.fm recent history changed while it was read.');
        }
        firstMetadata = firstMetadata || metadata;
        totalPages = metadata.totalPages;
        total = metadata.total;
      } else if (page === 1) {
        totalPages = parseInt(attr.totalPages, 10);
        total = parseInt(attr.total, 10);
      }

      for (const track of rowsFrom(recentTracks.track)) {
        if (!track || !track.date) {
          if (options?.requireComplete
            && !(track && track['@attr'] && track['@attr'].nowplaying === 'true')) {
            throw new Error('Last.fm returned an invalid recent-history play.');
          }
          continue;
        }
        if (options?.requireComplete) {
          const timestamp = nonnegativeInteger(track.date.uts);
          if (typeof track.name !== 'string' || !track.name.trim()
            || !track.artist || typeof track.artist['#text'] !== 'string' || !track.artist['#text'].trim()
            || !Number.isSafeInteger(timestamp) || !Number.isFinite(new Date(timestamp * 1000).getTime())) {
            throw new Error('Last.fm returned an invalid recent-history play.');
          }
          const key = JSON.stringify([track.artist['#text'].toLowerCase(), track.name.toLowerCase(), timestamp]);
          if (seen.has(key)) {
            throw new Error('Last.fm repeated a recent-history play.');
          }
          seen.add(key);
        }
        allScrobbles.push(this.trackToScrobble(track));
      }
      onProgress?.(allScrobbles.length, total);
    };

    addPage(await requestPage(1), 1);
    for (let page = 2; page <= totalPages; page++) {
      addPage(await requestPage(page), page);
    }
    if (options?.requireComplete && allScrobbles.length !== total) {
      throw new Error('Last.fm returned incomplete recent history.');
    }
    return allScrobbles;
  }

  /**
   * Fetch all-time per-track play counts using Last.fm's paginated top tracks.
   * This avoids downloading every individual play when only counts are needed.
   */
  public async getAllTimeTrackCounts(
    onProgress?: (page: number, totalPages: number) => void,
  ): Promise<LibraryTrackCount[]> {
    const { userName } = this;
    if (!userName || !this.userAuthKey) {
      throw new Error('Not authenticated.');
    }

    const pageSize = 200;
    const requestPage = (page: number) => this.makeRequest('GET', {
      method: 'user.gettoptracks',
      user: userName,
      period: 'overall',
      limit: String(pageSize),
      page: String(page),
    }, true);
    const seen = new Set<string>();
    const parsePage = (response: any, page: number) => {
      const topTracks = response && response.toptracks;
      const metadata = paginationMetadata(topTracks && topTracks['@attr'], page);
      const rows = rowsFrom(topTracks && topTracks.track);
      const expectedRows = Math.max(0, Math.min(metadata.perPage, metadata.total - (page - 1) * metadata.perPage));
      if (rows.length !== expectedRows) {
        throw new Error('Last.fm returned incomplete top-track pagination.');
      }
      const counts = rows.map((row: any) => {
        const artist = row.artist && row.artist.name;
        const track = row.name;
        const playCount = nonnegativeInteger(row.playcount);
        if (typeof artist !== 'string' || !artist.trim() || typeof track !== 'string' || !track.trim()
          || !Number.isSafeInteger(playCount)) {
          throw new Error('Last.fm returned an invalid top-track count.');
        }
        const key = JSON.stringify([artist.toLowerCase(), track.toLowerCase()]);
        if (seen.has(key)) { throw new Error('Last.fm repeated a top track.'); }
        seen.add(key);
        return { artist, track, playCount };
      });
      return { metadata, counts };
    };

    const firstPage = parsePage(await requestPage(1), 1);
    const result = [...firstPage.counts];
    onProgress?.(1, firstPage.metadata.totalPages);
    for (let page = 2; page <= firstPage.metadata.totalPages; page++) {
      const nextPage = parsePage(await requestPage(page), page);
      if (!samePagination(firstPage.metadata, nextPage.metadata)) {
        throw new Error('Last.fm returned incomplete top-track pagination.');
      }
      result.push(...nextPage.counts);
      onProgress?.(page, firstPage.metadata.totalPages);
    }
    return result;
  }

  /** Total stored plays, used to detect changes while a recovery estimate is open. */
  public async getLibraryCount(): Promise<number> {
    if (!this.userName) {
      throw new Error('Couldn\'t find username');
    }
    const response = await this.readRecentTracks({
      method: 'user.getrecenttracks',
      user: this.userName,
      limit: '1',
    });
    const attr = response && response.recenttracks && response.recenttracks['@attr'];
    const total = nonnegativeInteger(attr && attr.total);
    if (!Number.isSafeInteger(total)) {
      throw new Error('Last.fm did not report a valid scrobble count');
    }
    return total;
  }

  /**
   * How many scrobbles Last.fm has actually *stored* for this user with
   * timestamps in [fromSec, toSec]. A `track.scrobble` reply cannot answer
   * that: Last.fm reports plays over its daily cap as accepted and then keeps
   * none of them, so reading the library back is the only source of truth.
   */
  public async countStoredScrobbles(fromSec: number, toSec: number): Promise<number> {
    if (this.userName === null) {
      throw new Error('Couldn\'t find username');
    }
    const response = await this.readRecentTracks({
      method: 'user.getrecenttracks',
      user: this.userName,
      from: String(Math.floor(fromSec)),
      to: String(Math.ceil(toSec)),
      limit: '1',
    });
    const attr = response && response.recenttracks && response.recenttracks['@attr'];
    const total = parseInt(attr && attr.total, 10);
    if (!Number.isFinite(total)) {
      throw new Error('Last.fm did not report a scrobble count');
    }
    return total;
  }

  public async getTrackTimeMs(trackName: string, trackArtist: string): Promise<number> {
    // TODO this could be better done with musicbrainz/spotify api instead?
    // That way we wouldn't rely on last.fm's track length data
    const cacheKey = `${trackArtist.toLowerCase()}\u0000${trackName.toLowerCase()}`;
    const cached = this.trackDurationCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const requestParams = {
      method: 'track.getInfo',
      artist: trackArtist,
      track: trackName,
    };

    let response;
    try {
      response = await this.makeRequest('GET', requestParams);
    } catch (e) {
      // "Track not found" is a permanent answer, and a track a user played 40
      // times would otherwise be looked up (and rejected) 40 times. Rate limits
      // and network blips are *not* permanent, so those stay uncached.
      if (this.isLastFmApiError(e) && !LastFm.isRateLimitError(e)) {
        this.trackDurationCache.set(cacheKey, 0);
      }
      throw e;
    }

    // Last.fm happily returns a track with a missing, empty or non-numeric
    // duration. Returning NaN from here poisoned every downstream comparison
    // (every `NaN > x` is false), which silently discarded the play instead of
    // falling back to the caller's generous default. 0 means "unknown".
    const listenTime = parseInt(response.track && response.track.duration, 10);
    const durationMs = Number.isFinite(listenTime) && listenTime > 0 ? listenTime : 0;

    this.trackDurationCache.set(cacheKey, durationMs);
    return durationMs;
  }

  public async getSession(): Promise<any> {
    if (!this.userAuthToken) {
      throw new Error('Couldn\'t find an authentication token');
    }

    const requestParams = {
      method: 'auth.getSession',
      token: this.userAuthToken,
    };

    const response = await this.makeRequest('GET', requestParams, true);

    return response.session;
  }

  // https://www.last.fm/api/show/track.scrobble
  public async scrobblePlay(play: Scrobble, timestampSecOverride?: number): Promise<ScrobbleResult> {
    if (!this.userAuthKey) {
      throw new NotAuthenticatedError();
    }
    const timestampSec = timestampSecOverride !== undefined
      ? timestampSecOverride
      : Math.floor(play.timestamp.getTime() / 1000);
    const params = protocol.buildScrobbleParams([{
      artist: play.artist,
      track: play.track,
      album: play.album,
      timestampSec,
    }]);
    const response = await this.makeRequest('POST', params, true);
    return LastFm.parseScrobbleResponse(response);
  }

  /**
   * A 200 from track.scrobble does not mean the play was stored. Last.fm
   * reports per-scrobble rejections in `ignoredMessage`, which this client used
   * to discard entirely — so expired timestamps and daily-limit rejections were
   * counted as successes.
   *
   * Defaults to "accepted" whenever the shape is unrecognised: an unparseable
   * response must never turn a working scrobble into a reported failure.
   */
  private static parseScrobbleResponse(response: any): ScrobbleResult {
    const { outcomes } = protocol.parseScrobbleResponse(response, 1);
    const [outcome] = outcomes;
    return {
      accepted: outcome.accepted ? 1 : 0,
      ignored: outcome.accepted ? 0 : 1,
      ignoredCode: outcome.ignoredCode,
      ignoredMessage: outcome.ignoredMessage,
    };
  }

  /** https://www.last.fm/api/show/track.scrobble — ignoredMessage codes. */
  public static describeIgnoreCode(code: number, message: string): string {
    return protocol.describeIgnoreCode(code, message);
  }

  /**
   * `user.getrecenttracks`, signed with the session key when there is one.
   *
   * Last.fm refuses an unsigned read of a profile whose recent listening is
   * hidden (error 17) but answers its owner's signed one, so unsigned reads
   * never confirmed a single play for those users (#137). A key Last.fm
   * rejects (error 9) is retried unsigned, as every read was before: the
   * scrobble step owns telling the user to sign in again, and a public
   * profile's history is still readable meanwhile.
   */
  private async readRecentTracks(params: {[key: string]: string}): Promise<any> {
    if (!this.userAuthKey) {
      return this.makeRequest('GET', params);
    }
    try {
      return await this.makeRequest('GET', params, true);
    } catch (e) {
      if (!LastFm.isSessionKeyError(e)) {
        throw e;
      }
      return this.makeRequest('GET', params);
    }
  }

  private async makeRequest(
    httpMethod: string,
    params: {[key: string]: string},
    authenticatedRequest = false,
    maxRetries = 3,
  ): Promise<any> {
    // Work on a copy so signing never writes credentials (api_key/sk/api_sig)
    // back into the caller's object.
    const requestParams: {[key: string]: string} = { ...params, api_key: this.lfmApiKey };

    // Decide which api key to use
    if (authenticatedRequest) {
      // auth.getSession is how a replacement key is obtained, so it must not
      // carry (or be signed with) the key it is replacing.
      if (this.userAuthKey && params.method !== 'auth.getSession') {
        requestParams.sk = this.userAuthKey;
      }
      const sig = this.getMethodSignature(requestParams);
      requestParams.api_sig = sig;
    }

    const paramsString = this.paramObjectToString(requestParams);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        let fetchResponse;
        if (httpMethod === 'POST') {
          fetchResponse = await fetch(this.API_BASE_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `format=json&${paramsString}`,
          });
        } else {
          const requestURL = `${this.API_BASE_URL}?format=json&${paramsString}`;
          fetchResponse = await fetch(requestURL, { method: httpMethod });
        }

        // Retry on 429 (rate limited) or 5xx server errors
        if (fetchResponse.status === 429 || fetchResponse.status >= 500) {
          if (attempt < maxRetries) {
            const backoff = 2 ** (attempt + 1) * 1000;
            await new Promise((r) => setTimeout(r, backoff));
            continue;
          }
        }

        const response = await fetchResponse.json();

        // Last.fm error code 29 = rate limit exceeded
        if (response.error === 29 && attempt < maxRetries) {
          const backoff = 2 ** (attempt + 1) * 1000;
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }

        if (response.error) {
          throw new Error(this.buildLastFmErrorMessage(
            fetchResponse.status,
            response.error,
            response.message,
            requestParams,
          ));
        }

        await new Promise((r) => setTimeout(r, this.API_RATE_BUFFER_MS));

        return response;
      } catch (e) {
        if (attempt < maxRetries && !this.isLastFmApiError(e)) {
          const backoff = 2 ** (attempt + 1) * 1000;
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
        throw e;
      }
    }

    // Unreachable: the final attempt either returns or throws. Kept so the
    // method never resolves to undefined if the loop bounds ever change.
    throw new Error('Last.fm request exhausted all retries without a response');
  }

  private getMethodSignature(params: {[key: string]: any}) {
    return protocol.signParams(params, this.lfmSharedSecret);
  }

  private paramObjectToString(params: {[key: string]: string}) {
    return protocol.encodeParams(params);
  }

  private buildLastFmErrorMessage(
    httpStatus: number,
    errorCode: number | string,
    errorMessage: string,
    params: {[key: string]: string},
  ): string {
    return protocol.buildLastFmErrorMessage(httpStatus, errorCode, errorMessage, params);
  }

  private isLastFmApiError(error: unknown): boolean {
    return protocol.isLastFmApiError(error);
  }

  public static isRateLimitError(error: unknown): boolean {
    return protocol.isRateLimitError(error);
  }

  public static isAuthTokenError(error: unknown): boolean {
    return protocol.isAuthTokenError(error);
  }

  // Last.fm error 9 "Invalid session key - Please re-authenticate": the stored
  // session key has been invalidated. Nothing about the request is at fault and
  // retrying it can only fail the same way; the user has to sign in again.
  public static isSessionKeyError(error: unknown): boolean {
    return protocol.isInvalidSessionKeyError(error);
  }

  // Error 17: Last.fm won't show this user's library to the request.
  public static isLoginRequiredError(error: unknown): boolean {
    return protocol.isLoginRequiredError(error);
  }

  // Error 33: the API key's owner needs Last.fm Pro for reads. Scrobbling works.
  public static isProRequiredError(error: unknown): boolean {
    return protocol.isProRequiredError(error);
  }

  // No session key at all, so nothing was sent. Like error 9 the only way
  // forward is signing in, and the track is not at fault.
  public static isNotAuthenticatedError(error: unknown): boolean {
    return error instanceof NotAuthenticatedError;
  }

  // A failed `fetch` (offline, DNS failure, connection reset, CORS, ad-blocker,
  // etc.) rejects with a TypeError rather than an HTTP response. These are
  // transient connectivity problems, not a problem with a specific track, so
  // callers should pause and retry rather than treat the track as failed.
  // The message differs per browser: "Failed to fetch" (Chrome/Edge),
  // "NetworkError when attempting to fetch resource." (Firefox),
  // "Load failed" (Safari).
  public static isNetworkError(error: unknown): boolean {
    return protocol.isNetworkError(error);
  }

  // TODO make a class for the api response instead of any
  private trackToScrobble(track: any): Scrobble {
    return new Scrobble(
      track.name,
      track.artist['#text'],
      new Date(parseInt(track.date.uts, 10) * 1000),
    );
  }

  /**
   * Last.fm expects integer UNIX timestamps. Sending `1784563202.848` is not
   * something the API promises to handle, and the fractional part appeared in
   * every `user.getrecenttracks` window the duplicate check requested.
   *
   * The two ends round outwards so the window can only ever widen: a duplicate
   * check that misses a scrobble writes a real duplicate into the user's
   * library, whereas one that looks slightly too far costs nothing.
   */
  private static dateToSecondsString(date: Date, round: 'floor' | 'ceil' = 'floor'): string {
    const seconds = date.getTime() / 1000;
    return String(round === 'ceil' ? Math.ceil(seconds) : Math.floor(seconds));
  }
}
