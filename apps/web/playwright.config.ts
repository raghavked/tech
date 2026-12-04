import { defineConfig } from "@playwright/test";

// The two ports and the store folder: fixed by default, moved with HENOSIS_SMOKE_PORT (the
// preview) and HENOSIS_SMOKE_API_PORT (the server) so two checkouts can run the smoke at once.
const WEB_PORT = Number(process.env.HENOSIS_SMOKE_PORT ?? 4173);
const API_PORT = Number(process.env.HENOSIS_SMOKE_API_PORT ?? 7730);
const STORE = API_PORT === 7730 ? "../../store-web-smoke" : `../../store-web-smoke-${API_PORT}`;
// A second pair, one port up: a server of workspaces (HENOSIS_TENANCY=workspaces) that starts
// empty, for test/workspaces.spec.ts, where a company makes its workspace and invites people.
const WS_WEB_PORT = WEB_PORT + 1;
const WS_API_PORT = API_PORT + 1;
const WS_STORE = `${STORE}-workspaces`;
// A third pair, two ports up: the same server of workspaces with built-in accounts
// (HENOSIS_AUTH=accounts), for test/accounts.spec.ts, where people sign up with an email and
// a password.
const ACCT_WEB_PORT = WEB_PORT + 2;
const ACCT_API_PORT = API_PORT + 2;
const ACCT_STORE = `${STORE}-accounts`;
// A stand-in push service that test/push.spec.ts runs itself, seven ports up: the first
// server is told it may send web push there (HENOSIS_PUSH_HOSTS); the other two are not, so
// on them an address like it is refused when a device is saved.
const PUSH_PORT = API_PORT + 7;

export default defineConfig({
  testDir: "./test",
  // Only the Playwright specs: the *.test.ts files beside them belong to vitest.
  testMatch: /.*\.spec\.ts$/,
  // test/live.spec.ts proves a hosted deployment and has its own config (playwright.live.config.ts).
  testIgnore: /live\.spec\.ts$/,
  timeout: 60_000,
  // Every flow shares one server and one built app, and the suite runs two files at a time: an
  // assertion gets longer than the default five seconds before it is called a failure.
  expect: { timeout: 10_000 },
  // In CI a flow that fails once is run once more and reported as flaky, not hidden; locally a
  // failure is a failure.
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    // The full Chromium build, headless. Playwright's default for headless runs is a cut-down
    // "headless shell" that has no notifications or push in it: it says every permission is
    // denied and the page crashes when a worker is handed a push (test/push.spec.ts).
    channel: "chromium",
    // A preinstalled Chromium can be used instead of a download (e.g. cloud sandboxes).
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
  },
  // Both servers are polled and used at 127.0.0.1, so both bind 127.0.0.1 explicitly. `vite
  // preview` listens on "localhost" by default, and on a host whose /etc/hosts maps localhost to
  // ::1 as well (GitHub's Ubuntu runners do) Node resolves that to ::1 first, so the preview would
  // answer only on [::1]:4173 and this config would wait out its timeout on 127.0.0.1:4173.
  // Both servers' stdout is shown too, so a failed start in CI says what each server printed.
  webServer: [
    {
      // A fresh store every run: claims held by a previous run's sessions would refuse this run's writes.
      // The fixtures give each flow in test/flows.spec.ts its own project (claims are per project),
      // one users.json lead who may set project direction, and the member models a council convenes.
      command: `rm -rf ${STORE} && mkdir -p ${STORE} && cp test/fixtures/orgs.json test/fixtures/users.json test/fixtures/agents.json ${STORE}/ && node ../../packages/cli/dist/main.js serve --port ${API_PORT} --host 127.0.0.1 --dir ${STORE}`,
      url: `http://127.0.0.1:${API_PORT}/health`,
      reuseExistingServer: false,
      stdout: "pipe",
      stderr: "pipe",
      env: { HENOSIS_OFFLINE: "1", HENOSIS_PUSH_HOSTS: `127.0.0.1:${PUSH_PORT}` },
    },
    {
      command: `pnpm exec vite preview --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
      url: `http://127.0.0.1:${WEB_PORT}`,
      reuseExistingServer: false,
      stdout: "pipe",
      stderr: "pipe",
      // The preview proxies /ws and /api to the server this config started.
      env: { HENOSIS_WS: process.env.HENOSIS_WS ?? `ws://127.0.0.1:${API_PORT}` },
    },
    {
      command: `rm -rf ${WS_STORE} && node ../../packages/cli/dist/main.js serve --port ${WS_API_PORT} --host 127.0.0.1 --dir ${WS_STORE}`,
      url: `http://127.0.0.1:${WS_API_PORT}/health`,
      reuseExistingServer: false,
      stdout: "pipe",
      stderr: "pipe",
      env: { HENOSIS_OFFLINE: "1", HENOSIS_TENANCY: "workspaces" },
    },
    {
      command: `pnpm exec vite preview --host 127.0.0.1 --port ${WS_WEB_PORT} --strictPort`,
      url: `http://127.0.0.1:${WS_WEB_PORT}`,
      reuseExistingServer: false,
      stdout: "pipe",
      stderr: "pipe",
      env: { HENOSIS_WS: `ws://127.0.0.1:${WS_API_PORT}` },
    },
    {
      command: `rm -rf ${ACCT_STORE} && node ../../packages/cli/dist/main.js serve --port ${ACCT_API_PORT} --host 127.0.0.1 --dir ${ACCT_STORE}`,
      url: `http://127.0.0.1:${ACCT_API_PORT}/health`,
      reuseExistingServer: false,
      stdout: "pipe",
      stderr: "pipe",
      env: { HENOSIS_OFFLINE: "1", HENOSIS_TENANCY: "workspaces", HENOSIS_AUTH: "accounts" },
    },
    {
      command: `pnpm exec vite preview --host 127.0.0.1 --port ${ACCT_WEB_PORT} --strictPort`,
      url: `http://127.0.0.1:${ACCT_WEB_PORT}`,
      reuseExistingServer: false,
      stdout: "pipe",
      stderr: "pipe",
      env: { HENOSIS_WS: `ws://127.0.0.1:${ACCT_API_PORT}` },
    },
  ],
});
