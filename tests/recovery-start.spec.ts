import { expect, Page, test } from '@playwright/test';
import JSZip from 'jszip';
import { interceptLastFm, mockLastFmAuth } from './lastfmMock';

async function recoveryReadyToSend(page: Page) {
  await page.route(
    /^https:\/\/(fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net)\//,
    (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '' }),
  );
  const library = await interceptLastFm(page);
  await page.goto('/#/recover');
  await mockLastFmAuth(page);
  await page.reload();

  const zip = new JSZip();
  zip.file('Streaming_History_Audio_0.json', JSON.stringify([{
    ts: new Date(Date.now() - 30 * 86400000).toISOString(),
    master_metadata_track_name: 'Missing Track',
    master_metadata_album_artist_name: 'Example Artist',
    master_metadata_album_album_name: 'An Album',
    ms_played: 300000,
  }]));
  await page.locator('.recover-page input[type="file"]').setInputFiles({
    name: 'spotify.zip',
    mimeType: 'application/zip',
    buffer: await zip.generateAsync({ type: 'nodebuffer' }),
  });
  await page.getByRole('button', { name: 'Find my missing plays' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.locator('.scrobble-action-bar button').click();
  await page.getByRole('button', { name: 'Start scrobbling' }).click();
  await expect(page.locator('text=1 tracks ready to scrobble')).toBeVisible();
  return library;
}

test('rechecks recovery history immediately before the first send', async ({ page }) => {
  const library = await recoveryReadyToSend(page);
  library.add({
    track: 'Missing Track',
    artist: 'Example Artist',
    album: 'An Album',
    uts: Math.floor(Date.now() / 1000),
  });

  await page.getByRole('button', { name: 'Scrobble', exact: true }).click();

  await expect(page.locator('.recover-error')).toContainText('Last.fm history changed');
  expect(library.requests.filter((request) => request.method === 'track.scrobble')).toHaveLength(0);
});

test('does not send a recovery when its final library read fails', async ({ page }) => {
  const library = await recoveryReadyToSend(page);
  library.recentTracksError = 8;

  await page.getByRole('button', { name: 'Scrobble', exact: true }).click();

  await expect(page.locator('.recovery-start-error')).toContainText("Couldn't recheck your Last.fm history");
  expect(library.requests.filter((request) => request.method === 'track.scrobble')).toHaveLength(0);
  library.recentTracksError = 0;
  await page.getByRole('button', { name: 'Scrobble', exact: true }).click();
  await expect(page.locator('text=Finished scrobbling')).toBeVisible();
  expect(library.requests.filter((request) => request.method === 'track.scrobble')).toHaveLength(1);
});

test('releases the send lock if the final recovery library read stalls', async ({ page }) => {
  const library = await recoveryReadyToSend(page);
  let releaseRead: () => void = () => undefined;
  let markReadStarted: () => void = () => undefined;
  const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
  const readReleased = new Promise<void>((resolve) => { releaseRead = resolve; });
  await page.route('https://ws.audioscrobbler.com/**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('method') === 'user.getrecenttracks') {
      markReadStarted();
      await readReleased;
    }
    await route.fallback();
  });
  try {
    await page.getByRole('button', { name: 'Scrobble', exact: true }).click();
    await readStarted;
    await expect(page.locator('.recovery-start-error')).toContainText(
      "Couldn't recheck your Last.fm history",
      { timeout: 20000 },
    );
    const lockAvailable = await page.evaluate(() => navigator.locks.request(
      'scrobblify.sending',
      { ifAvailable: true },
      (lock) => !!lock,
    ));
    expect(lockAvailable).toBe(true);
    expect(library.requests.filter((request) => request.method === 'track.scrobble')).toHaveLength(0);
  } finally {
    releaseRead();
  }
});

test('does not send a recovery after its Last.fm account changes', async ({ page }) => {
  const library = await recoveryReadyToSend(page);
  await page.evaluate(() => {
    localStorage.setItem('scrobblifyLfmUserName', 'otheruser');
    localStorage.setItem('scrobblifyLfmAuthKey', 'other-session-key');
  });

  await page.getByRole('button', { name: 'Scrobble', exact: true }).click();

  await expect(page.locator('.recover-error')).toContainText('Last.fm account changed');
  expect(library.requests.filter((request) => request.method === 'track.scrobble')).toHaveLength(0);
});

test('rechecks recovery after waiting for another sending tab', async ({ page, context }) => {
  const library = await recoveryReadyToSend(page);
  const otherTab = await context.newPage();
  await otherTab.goto('/not-found');
  await otherTab.evaluate(() => {
    navigator.locks.request('scrobblify.sending', async () => new Promise<void>((resolve) => {
      (window as any).releaseRecoveryTestLock = resolve;
    }));
  });
  await expect.poll(
    () => otherTab.evaluate(() => typeof (window as any).releaseRecoveryTestLock),
  ).toBe('function');
  try {
    await page.getByRole('button', { name: 'Scrobble', exact: true }).click();
    await expect(page.getByText('Another Scrobblify tab is already scrobbling.', { exact: false })).toBeVisible();
    library.add({
      track: 'Missing Track',
      artist: 'Example Artist',
      album: 'An Album',
      uts: Math.floor(Date.now() / 1000),
    });
  } finally {
    await otherTab.evaluate(() => (window as any).releaseRecoveryTestLock());
  }

  await expect(page.locator('.recover-error')).toContainText('Last.fm history changed', { timeout: 15000 });
  expect(library.requests.filter((request) => request.method === 'track.scrobble')).toHaveLength(0);
});

test('does not send a recovery after leaving while the send lock is being acquired', async ({ page }) => {
  const library = await recoveryReadyToSend(page);
  await page.evaluate(() => {
    const request = navigator.locks.request.bind(navigator.locks);
    (navigator.locks as any).request = (name: string, options: any, callback: any) => {
      if (name !== 'scrobblify.sending') { return request(name, options, callback); }
      return request(name, options, async (lock) => {
        await new Promise<void>((resolve) => {
          (window as any).releaseDelayedSendLock = resolve;
        });
        return callback(lock);
      }).finally(() => { (window as any).delayedSendLockSettled = true; });
    };
  });

  await page.getByRole('button', { name: 'Scrobble', exact: true }).click();
  await expect.poll(
    () => page.evaluate(() => typeof (window as any).releaseDelayedSendLock),
  ).toBe('function');
  await page.evaluate(() => { window.location.hash = '#/'; });
  await expect(page.locator('.scrobble-action-bar')).toHaveCount(0);
  await page.evaluate(() => (window as any).releaseDelayedSendLock());

  await expect.poll(
    () => page.evaluate(() => (window as any).delayedSendLockSettled),
    { timeout: 15000 },
  ).toBe(true);
  expect(library.requests.filter((request) => request.method === 'track.scrobble')).toHaveLength(0);
});

test('does not retry a refused send lock after leaving recovery', async ({ page }) => {
  const library = await recoveryReadyToSend(page);
  await page.evaluate(() => {
    const request = navigator.locks.request.bind(navigator.locks);
    (window as any).recoveryLockRequests = 0;
    (navigator.locks as any).request = (name: string, options: any, callback: any) => {
      if (name !== 'scrobblify.sending') { return request(name, options, callback); }
      (window as any).recoveryLockRequests += 1;
      if ((window as any).recoveryLockRequests > 1) { return request(name, options, callback); }
      return new Promise<void>((resolve) => {
        (window as any).refuseDelayedSendLock = () => {
          callback(null);
          resolve();
        };
      });
    };
  });

  await page.getByRole('button', { name: 'Scrobble', exact: true }).click();
  await expect.poll(
    () => page.evaluate(() => typeof (window as any).refuseDelayedSendLock),
  ).toBe('function');
  await page.evaluate(() => { window.location.hash = '#/'; });
  await expect(page.locator('.scrobble-action-bar')).toHaveCount(0);
  await page.evaluate(() => (window as any).refuseDelayedSendLock());
  await page.waitForTimeout(6000);

  expect(await page.evaluate(() => (window as any).recoveryLockRequests)).toBe(1);
  expect(library.requests.filter((request) => request.method === 'track.scrobble')).toHaveLength(0);
});
