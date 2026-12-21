import path from 'path';
import { expect, Page, test } from '@playwright/test';
import { interceptLastFm } from '../lastfmMock';

// Runs against the LIVE site (playwright.prod.config.ts), after every deploy
// and on a schedule; see "Post-deploy checks" in AGENTS.md. It must stay
// read-only: nothing is signed in, nothing is scrobbled, Last.fm is mocked,
// and PostHog is blocked so CI never shows up as a user in analytics.

const FIXTURE_ZIP = path.resolve(__dirname, '..', 'fixtures', 'test-spotify-data.zip');

async function isolate(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.route(/^https:\/\/[^/]*posthog\.com\//, (route) => route.abort());
  await interceptLastFm(page);
  return errors;
}

test('home boots the deployed build without errors', async ({ page, request }) => {
  const errors = await isolate(page);
  const version = await (await request.get(`version.json?t=${Date.now()}`)).json();

  await page.goto('./');
  // The footer's build tooltip comes from the bundle itself, so this proves
  // browsers are handed the build version.json names, not a cached older one.
  const footer = page.locator('span[data-build-check]');
  await expect(footer).toHaveAttribute('title', new RegExp(`^${version.sha} `));
  await expect(page.getByRole('button').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('an export parses on the scrobble page', async ({ page }) => {
  const errors = await isolate(page);
  await page.goto('scrobble');
  await page.locator('.drop-zone input[type="file"]').setInputFiles(FIXTURE_ZIP);
  await page.locator('label:has-text("Scrobble tracks older than 2 weeks")').click();
  await page.locator('button:has-text("Find tracks")').click();
  // 6 entries minus 1 podcast, as in scrobblify.spec.ts.
  await expect(page.locator('text=5 plays')).toBeVisible({ timeout: 30000 });
  expect(errors).toEqual([]);
});

for (const route of ['about', 'recover']) {
  test(`/${route} loads its route chunk`, async ({ page }) => {
    const errors = await isolate(page);
    const failedChunks: string[] = [];
    page.on('response', (r) => {
      if (/\/scrobblify\/(js|css)\//.test(r.url()) && r.status() >= 400) failedChunks.push(`${r.status()} ${r.url()}`);
    });
    await page.goto(route);
    await expect(page.locator('#app')).not.toBeEmpty();
    await page.waitForLoadState('networkidle');
    expect(failedChunks).toEqual([]);
    expect(errors).toEqual([]);
  });
}
