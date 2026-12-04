#!/usr/bin/env node
/**
 * The measurement behind docs/17_performance.md, "An idle tab": how many requests one signed-in
 * tab makes in a minute while nothing happens, with a session open (the tab holds a socket)
 * and on the inbox page (it holds none).
 *
 *   PW_CHROMIUM=<chrome> node scripts/idle-tab.mjs [--repo .] [--port 5760] [--seconds 60] [--json out.json]
 *
 * `--repo` names the checkout whose built server and built web app are used (`pnpm build`
 * there first), so two versions are measured the same way. The script starts `henosis serve`
 * on a new folder store as a server of workspaces, and `vite preview` in front of it, on
 * `--port` and the one after.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const rest = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith("--")) continue;
  const next = rest[i + 1];
  if (next !== undefined && !next.startsWith("--")) args[rest[i++].slice(2)] = next;
  else args[rest[i].slice(2)] = true;
}
const repo = path.resolve(String(args.repo ?? "."));
const webPort = Number(args.port ?? 5760);
const apiPort = webPort + 1;
const seconds = Number(args.seconds ?? 60);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const require = createRequire(path.join(repo, "apps/web/package.json"));
const { chromium } = require("@playwright/test");

const store = await fs.mkdtemp(path.join(os.tmpdir(), "henosis-idle-"));
const children = [];
function start(cmd, argv, opts) {
  const child = spawn(cmd, argv, { stdio: "ignore", ...opts });
  children.push(child);
  return child;
}
async function up(url) {
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not yet
    }
    await sleep(100);
  }
  throw new Error(`${url} did not answer`);
}

let out;
try {
  start(
    "node",
    [
      path.join(repo, "packages/cli/dist/main.js"),
      "serve",
      "--port",
      String(apiPort),
      "--host",
      "127.0.0.1",
      "--dir",
      store,
    ],
    { env: { ...process.env, HENOSIS_OFFLINE: "1", HENOSIS_TENANCY: "workspaces" } },
  );
  start(
    "pnpm",
    ["exec", "vite", "preview", "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"],
    {
      cwd: path.join(repo, "apps/web"),
      env: { ...process.env, HENOSIS_WS: `ws://127.0.0.1:${apiPort}` },
    },
  );
  await up(`http://127.0.0.1:${apiPort}/health`);
  await up(`http://127.0.0.1:${webPort}`);

  const browser = await chromium.launch(
    process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
  );
  const page = await browser.newPage({ baseURL: `http://127.0.0.1:${webPort}` });
  await page.goto("/");
  await page.getByLabel("Your name").fill("Ana");
  await page.getByLabel("User id").fill("ana");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByText("Signed in as Ana").waitFor();
  const made = await (
    await page.request.post("/api/workspaces?user=ana&name=Ana", { data: { name: "Quiet" } })
  ).json();
  const projectId = made.workspace.teams[0].projects[0].id;
  const sessionId = `${projectId}-quiet`;
  await page.reload();
  await page.getByRole("button", { name: /^General/ }).waitFor();
  await page.evaluate(
    ({ projectId, sessionId }) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws`);
        setTimeout(() => reject(new Error("the session was not made in time")), 20000);
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "project.subscribe", projectId, userId: "ana", tail: 1 }));
          ws.send(
            JSON.stringify({ type: "session.create", sessionId, title: "Quiet work", policy: {} }),
          );
          ws.send(JSON.stringify({ type: "fleet.brief" }));
        };
        ws.onmessage = (m) => {
          if (JSON.parse(String(m.data)).type !== "fleet.brief") return;
          ws.close();
          resolve();
        };
      }),
    { projectId, sessionId },
  );

  const asked = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) asked.push(u.pathname);
  });
  const tally = (list) => {
    const by = {};
    for (const p of list) {
      const key = p.replace(/\/chat\/[^/]+\/unread$/, "/chat/:org/unread");
      by[key] = (by[key] ?? 0) + 1;
    }
    return by;
  };
  async function idle(hash, ready) {
    await page.goto(`/${hash}`);
    await ready();
    // What the page asks for as it opens is not the idle figure.
    await sleep(6000);
    const from = asked.length;
    await sleep(seconds * 1000);
    const list = asked.slice(from);
    return { perMinute: Math.round((list.length * 60) / seconds), requests: tally(list) };
  }
  const withSocket = await idle(`#/p/${projectId}/s/${sessionId}`, () =>
    page.locator("main").getByText("Quiet work").first().waitFor(),
  );
  const noSocket = await idle("#/inbox", () =>
    page.getByRole("heading", { name: "Inbox" }).first().waitFor(),
  );
  await browser.close();
  out = { repo, seconds, withSocket, noSocket };
  console.log(JSON.stringify(out, null, 2));
  if (args.json) await fs.writeFile(String(args.json), `${JSON.stringify(out, null, 2)}\n`);
} finally {
  for (const c of children) c.kill("SIGTERM");
  await sleep(300);
  await fs.rm(store, { recursive: true, force: true });
}
