import { defineConfig } from '@playwright/test';

/*
  Runs `tests/unreachable-worker/` against a build that has a background worker
  URL compiled in, the way `.env.production` does, pointing at a host that can
  never resolve (`.invalid` is reserved by RFC 2606).

  The default config serves a build with no worker URL at all, where the whole
  background layer is inert. That hid the fact that an unreachable worker
  stopped *every* user from scrobbling, beta or not. This config is the only
  place that path runs.

  Its own port and never a reused server: `VUE_APP_*` is inlined at compile
  time, so adopting a server started without it would test nothing.

  Override with UNREACHABLE_WORKER_PORT so parallel worktrees don't collide
  on 8471 (a separate variable from PORT: a default-config server already
  holds PORT with a build that has no VUE_APP_BACKGROUND_API). See "Local
  servers and ports" in AGENTS.md.
*/
const PORT = Number(process.env.UNREACHABLE_WORKER_PORT) || 8471;

export default defineConfig({
  testDir: './tests/unreachable-worker',
  timeout: 60000,
  use: {
    baseURL: `http://localhost:${PORT}`,
    headless: true,
    // Pins toLocaleString() output (e.g. "1,200 / 4,000") whatever the host's locale.
    locale: 'en-US',
  },
  webServer: {
    command: `npx vue-cli-service serve --port ${PORT}`,
    url: `http://localhost:${PORT}/scrobblify/`,
    reuseExistingServer: false,
    timeout: 180000,
    env: {
      VUE_APP_BACKGROUND_API: 'http://background.invalid',
    },
  },
});
