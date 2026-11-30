import { expect, test } from '@playwright/test';
import LastFm from '../src/api/LastFm';
import Scrobble from '../src/models/Scrobble';
import SpotifyListen from '../src/models/SpotifyListen';
import Scrobblify from '../src/scrobblify';

test('recovery rejects malformed Last.fm library totals', async () => {
  for (const total of [undefined, '', '-1', '1.5', '1x', '9007199254740992']) {
    const api = new LastFm('test-api-key', 'test-shared-secret');
    (api as any).userName = 'testuser';
    (api as any).userAuthKey = 'fake-session-key';
    (api as any).makeRequest = async () => ({ recenttracks: { '@attr': { total } } });
    await expect(api.getLibraryCount()).rejects.toThrow('valid scrobble count');
  }
});

test('reassigns competing recent matches so existing plays are not offered again', async () => {
  const base = Date.UTC(2026, 10, 28);
  const listens = [
    new SpotifyListen('Artist', 'abcdefghijklmnop', new Date(base), 200000),
    new SpotifyListen('Artist', 'xbcdefghijklmnop', new Date(base + 180000), 200000),
  ];
  const existing = [
    new Scrobble('xbcdefghijklmnop', 'Artist', new Date(base + 210000)),
    new Scrobble('abcdefghijklmnoq', 'Artist', new Date(base)),
  ];
  const scrobblify = new Scrobblify(new LastFm('test-api-key', 'test-shared-secret'));

  const result = await scrobblify.filterDuplicates(listens, undefined, existing, {
    consumeMatches: true,
    caseInsensitive: true,
  });

  expect(result.unique).toHaveLength(0);
  expect(result.duplicateMatches).toHaveLength(2);
});

test('reassigns an earlier match when a later listen has no alternative', async () => {
  const base = Date.UTC(2026, 10, 28);
  const listens = [
    new SpotifyListen('Artist', 'Track', new Date(base), 200000),
    new SpotifyListen('Artist', 'Track', new Date(base - 180000), 200000),
  ];
  const existing = [
    new Scrobble('Track', 'Artist', new Date(base)),
    new Scrobble('Track', 'Artist', new Date(base + 180000)),
  ];
  const scrobblify = new Scrobblify(new LastFm('test-api-key', 'test-shared-secret'));

  const result = await scrobblify.filterDuplicates(listens, undefined, existing, {
    consumeMatches: true,
    caseInsensitive: true,
  });

  expect(result.unique).toHaveLength(0);
  expect(result.duplicateMatches.map((match) => match.existing)).toEqual([
    existing[1],
    existing[0],
  ]);
});
