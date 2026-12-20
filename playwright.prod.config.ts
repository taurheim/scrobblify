import { defineConfig } from '@playwright/test';

// Read-only smoke tests against the deployed site; see "Post-deploy checks" in
// AGENTS.md. No webServer: it tests whatever is live at PROD_URL.
export default defineConfig({
  testDir: './tests/prod-smoke',
  timeout: 60000,
  retries: 2,
  use: {
    baseURL: process.env.PROD_URL || 'https://savas.ca/scrobblify/',
    headless: true,
    locale: 'en-US',
    userAgent: 'scrobblify-post-deploy-check (Playwright)',
  },
});
