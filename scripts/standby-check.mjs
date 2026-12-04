#!/usr/bin/env node
/**
 * The takeover measurement of docs/28_private_cloud.md, "Standby": against a running
 * `deploy/compose.yaml` with the standby profile, stop the server that serves (SIGKILL, or
 * SIGSTOP and later SIGCONT) while sessions are in the middle of agent turns and a browser has
 * one of them open, and report (a turn of the scripted model takes a few milliseconds, so to
 * have turns open for certain each session is brought to a deploy, which waits inside its turn
 * for an approval; the stop comes then, and the approval is given to the server that took over)
 *
 *   - how long until the other server serves (GET /api/ready through the web front);
 *   - how long until the sockets are back and the browser shows the session as live again;
 *   - whether every event a client was told before the stop is in the log afterwards, at the
 *     same place (an event is told only once the database has it);
 *   - which sessions had a turn open, and whether each one says so in its log and ended;
 *   - for SIGSTOP: that the frozen server ends itself when it wakes and comes back waiting.
 *
 *   node scripts/standby-check.mjs --url http://127.0.0.1:8080 --project henosis \
 *        [--signal KILL|STOP] [--sessions 6] [--frozen-for 30] [--json out.json] [--no-browser]
 *
 * Needs Docker on this machine (it finds the two server containers of the compose project and
 * signals the process inside the one that serves), `pnpm install`, and for the browser part a
 * Chromium: Playwright's own, or the binary PW_CHROMIUM names. Requests to localhost bypass
 * any proxy. It makes an account and a workspace of its own on the server it is pointed at.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const require = createRequire(path.join(root, "packages/server/package.json"));
const WebSocket = require("ws");

const args = parseArgs(process.argv.slice(2));
const base = String(args.url ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
const project = String(args.project ?? "henosis");
const signal = String(args.signal ?? "KILL").toUpperCase();
const sessions = Number(args.sessions ?? 6);
const frozenFor = Number(args["frozen-for"] ?? 30);
const wsUrl = `${base.replace(/^http/, "ws")}/ws`;
const PASSWORD = "a long enough password";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[a.slice(2)] = next;
      i++;
    } else out[a.slice(2)] = true;
  }
  return out;
}

function docker(...a) {
  return execFileSync("docker", a, { encoding: "utf8" }).trim();
}

/** The two server containers of the compose project: name, address inside Docker, process id. */
function servers() {
  return ["server", "standby"].map((service) => {
    const name = docker(
      "ps",
      "-a",
      "--filter",
      `label=com.docker.compose.project=${project}`,
      "--filter",
      `label=com.docker.compose.service=${service}`,
      "--format",
      "{{.Names}}",
    ).split("\n")[0];
    if (!name) throw new Error(`no ${service} container in compose project ${project}`);
    return { service, name };
  });
}

function inspect(name) {
  const [ip, pid, running, restarts] = docker(
    "inspect",
    "-f",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}} {{.State.Pid}} {{.State.Running}} {{.RestartCount}}",
    name,
  ).split(" ");
  return { ip, pid: Number(pid), running: running === "true", restarts: Number(restarts) };
}

async function get(url, token) {
  try {
    const res = await fetch(url, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(1500),
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: String(err?.message ?? err) };
  }
}

async function post(pathname, body, token) {
  const res = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${pathname}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

/** Which of the two says it serves, asked directly (not through the web front). */
async function whoServes(list) {
  for (const s of list) {
    const { ip } = inspect(s.name);
    if (!ip) continue;
    const r = await get(`http://${ip}:7700/api/ready`);
    if (r.status === 200) return s;
  }
  return null;
}

/**
 * One session over one socket, as a browser holds it: it keeps every event it was told, dials
 * again when the socket drops (from the last event it holds), approves what asks, and sends
 * the next directive when a turn ends, so a turn is under way most of the time.
 */
class Driver {
  events = [];
  ws = null;
  closed = false;
  drops = [];
  backAt = [];
  attempt = 0;
  sent = 0;
  heardAt = 0;
  askedAt = 0;
  constructor(sessionId, me, projectId, token) {
    this.sessionId = sessionId;
    this.me = me;
    this.projectId = projectId;
    this.token = token;
  }
  get last() {
    return this.events[this.events.length - 1];
  }
  /** A turn is open in what this client holds. */
  get turnOpen() {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const k = this.events[i].kind;
      if (k === "agent.turn.ended") return false;
      if (k === "agent.turn.started") return true;
    }
    return false;
  }
  dial() {
    if (this.closed) return;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    ws.on("open", () => {
      const last = this.last;
      ws.send(
        JSON.stringify({
          type: "join",
          sessionId: this.sessionId,
          projectId: this.projectId,
          title: `Takeover ${this.sessionId}`,
          actor: { id: this.me.id, kind: "human", name: this.me.name },
          userId: this.me.id,
          branch: "main",
          token: this.token,
          ...(last ? { sinceSeq: last.seq } : {}),
          ...(this.attempt ? { attempt: this.attempt } : {}),
        }),
      );
    });
    ws.on("message", (raw) => {
      this.heardAt = now();
      const m = JSON.parse(raw.toString());
      if (m.type === "snapshot") {
        const last = this.last;
        const first = m.events[0];
        if (last && (!first || first.seq === last.seq + 1)) this.events.push(...m.events);
        else this.events = [...m.events];
        if (this.attempt) this.backAt.push(now());
        this.attempt = 0;
        // Back on the server that took over: what the turn waited for is given now.
        if (this.waitingOn && !this.hold) {
          this.approve(this.waitingOn);
          this.waitingOn = null;
        }
        if (!this.turnOpen) this.next();
      } else if (m.type === "event") {
        this.events.push(m.event);
        if (m.event.kind === "approval.requested") {
          // Held back while the stop is being set up: the turn stays open, waiting for it.
          if (this.hold) this.waitingOn = m.event.payload.approvalId;
          else this.approve(m.event.payload.approvalId);
        }
        if (m.event.kind === "agent.turn.ended" && !this.paused) setTimeout(() => this.next(), 30);
      } else if (m.type === "error") {
        this.errors = [...(this.errors ?? []), m.message];
      }
    });
    const again = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(beat);
      if (this.closed) return;
      this.drops.push(now());
      this.attempt += 1;
      setTimeout(() => this.dial(), Math.min(250 * 2 ** Math.min(this.attempt - 1, 3), 2000));
    };
    ws.on("close", again);
    ws.on("error", () => {});
    // "Are you there", as the web app asks: a socket that hears nothing for a whole interval
    // is treated as closed (a frozen server closes nothing).
    this.askedAt = 0;
    const beat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (this.askedAt && this.heardAt < this.askedAt) {
        ws.removeAllListeners("close");
        ws.terminate();
        again();
        return;
      }
      this.askedAt = now();
      ws.send('{"type":"beat"}');
    }, 5000);
  }
  approve(approvalId) {
    this.ws?.send(
      JSON.stringify({ type: "vote", approvalId, vote: "approve", rating: 5, override: true }),
    );
  }
  next() {
    if (this.paused || this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
    if (this.hold && this.deployAsked) return;
    this.sent += 1;
    const what = `Build a ${WORDS[this.sent % WORDS.length]} helper number ${this.sent}`;
    // The one directive that ends in a deploy, which waits for an approval inside its turn.
    if (this.hold) this.deployAsked = true;
    this.ws.send(
      JSON.stringify({
        type: "directive",
        input: { text: this.hold ? `${what} and deploy it` : what },
      }),
    );
  }
  stop() {
    this.closed = true;
    this.ws?.close();
  }
}

const WORDS = ["parser", "greeter", "counter", "ledger", "sorter", "router", "mapper", "queue"];

/** The whole log of a session as the server holds it now, read over a fresh socket. */
function readLog(sessionId, me, projectId, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => reject(new Error(`no snapshot of ${sessionId}`)), 15000);
    ws.on("open", () =>
      ws.send(
        JSON.stringify({
          type: "join",
          sessionId,
          projectId,
          actor: { id: me.id, kind: "human", name: me.name },
          userId: me.id,
          branch: "main",
          token,
        }),
      ),
    );
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type !== "snapshot") return;
      clearTimeout(timer);
      ws.close();
      resolve(m.events);
    });
    ws.on("error", reject);
  });
}

async function openBrowser(email, projectId, sessionId) {
  if (args["no-browser"]) return null;
  let chromium;
  try {
    ({ chromium } = createRequire(path.join(root, "apps/web/package.json"))("@playwright/test"));
  } catch {
    console.log("browser: Playwright is not installed; skipped");
    return null;
  }
  const browser = await chromium.launch({
    ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
    args: ["--no-proxy-server"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${base}/app/`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.locator("form.acct").getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("navigation", { name: "Sidebar" }).waitFor();
  await page.goto(
    `${base}/app/#/p/${encodeURIComponent(projectId)}/s/${encodeURIComponent(sessionId)}`,
  );
  await page
    .getByText(/helper number/)
    .first()
    .waitFor({ timeout: 20000 });
  // What the page says about its connection, sampled inside the page with its own clock.
  await page.evaluate(() => {
    const w = window;
    w.__seen = [];
    const look = () => {
      const text = document.body.innerText;
      const re = /Reconnecting/.test(text);
      const last = w.__seen[w.__seen.length - 1];
      if (!last || last.re !== re) w.__seen.push({ at: Date.now(), re });
    };
    look();
    w.__look = setInterval(look, 50);
  });
  return { browser, page };
}

async function main() {
  const list = servers();
  const serving = await whoServes(list);
  if (!serving) throw new Error("neither server says it serves; is the stack up?");
  const other = list.find((s) => s !== serving);
  const otherHealth = await get(`http://${inspect(other.name).ip}:7700/api/health`);
  // (A standby that only just started may still be on its way to "waiting".)
  if (otherHealth.status !== 200 || otherHealth.body?.waiting !== true)
    throw new Error(`${other.name} is not waiting: ${JSON.stringify(otherHealth)}`);
  console.log(`serving: ${serving.name}; waiting: ${other.name}; signal: SIG${signal}`);

  // An account and a workspace of this run's own.
  const tag = Date.now().toString(36).slice(-6);
  const email = `takeover-${tag}@standby.test`;
  const signup = await post("/api/account/signup", { name: "Tess", email, password: PASSWORD });
  const token = signup.token;
  const me = { id: signup.account.userId ?? signup.account.id, name: "Tess" };
  const made = await post("/api/workspaces", { name: `Takeover ${tag}` }, token);
  const projectId = made.workspace.teams.flatMap((t) => t.projects)[0]?.id;
  if (!projectId) throw new Error("the new workspace has no project");

  const drivers = Array.from(
    { length: sessions },
    (_, i) => new Driver(`takeover-${tag}-${i + 1}`, me, projectId, token),
  );
  for (const d of drivers) d.dial();
  // Let them work for a while: every session has turns behind it and, mostly, one under way.
  await sleep(4000);
  const seen = await openBrowser(email, projectId, drivers[0].sessionId);

  // The stop. Each session is brought to a deploy that waits for its approval, so its turn
  // is open: the model has decided the call, the call has been asked for, nothing has run.
  const { pid } = inspect(serving.name);
  for (const d of drivers) d.hold = true;
  for (let i = 0; i < 2000 && drivers.some((d) => !d.waitingOn || !d.turnOpen); i++)
    await sleep(10);
  if (drivers.some((d) => !d.waitingOn))
    throw new Error("not every session reached its approval; nothing was stopped");
  const stoppedBefore = inspect(serving.name);
  const t0 = now();
  const wall0 = Date.now();
  process.kill(pid, signal === "STOP" ? "SIGSTOP" : "SIGKILL");
  for (const d of drivers) d.hold = false;
  const held = drivers.map((d) => ({
    told: d.events.map((e) => e.id),
    open: d.turnOpen,
    lastSeq: d.last?.seq ?? -1,
  }));
  console.log(
    `stopped ${serving.name} (pid ${pid}); ${held.filter((h) => h.open).length} of ${sessions} sessions had a turn open; ${held.reduce((n, h) => n + h.told.length, 0)} events told so far`,
  );

  // Until a server serves again: asked through the web front, and of each server directly,
  // each on its own beat so that a request that hangs holds up nothing else. The one that
  // takes over is whichever asks first once the lease has run out: the standby, or the
  // stopped server's own container when Docker has started it again by then.
  let frontReadyAt = null;
  let directReadyAt = null;
  let frontDownAt = null;
  let tookOver = null;
  const deadline = t0 + 120_000;
  const watchFront = (async () => {
    while (now() < deadline && frontReadyAt === null) {
      const at = now();
      const front = await get(`${base}/api/ready`);
      if (front.status !== 200 && frontDownAt === null) frontDownAt = at;
      // The front is the new server's once a server serves again and the front says ready.
      if (front.status === 200 && directReadyAt !== null) frontReadyAt = now();
      await sleep(40);
    }
  })();
  const watchDirect = async (s) => {
    while (now() < deadline && directReadyAt === null) {
      const st = inspect(s.name);
      // The stopped server only counts as a new process: after a restart.
      const fresh = s !== serving || (signal !== "STOP" && st.restarts > stoppedBefore.restarts);
      if (fresh && st.running && st.ip) {
        const r = await get(`http://${st.ip}:7700/api/ready`);
        if (r.status === 200 && directReadyAt === null) {
          directReadyAt = now();
          tookOver = s;
        }
      }
      await sleep(40);
    }
  };
  await Promise.all([watchFront, watchDirect(other), watchDirect(serving)]);
  if (frontReadyAt === null) throw new Error("nobody served within two minutes");

  // Until every socket is back and has caught up.
  for (let i = 0; i < 600 && drivers.some((d) => d.backAt.length === 0); i++) await sleep(50);
  const socketsBack = drivers.map((d) => (d.backAt[0] ?? Number.NaN) - t0);
  const socketsDropped = drivers.map((d) => (d.drops[0] ?? Number.NaN) - t0);

  // Carry on for a while on the new server, then stop asking and let the turns end.
  await sleep(6000);
  for (const d of drivers) d.paused = true;
  for (let i = 0; i < 300 && drivers.some((d) => d.turnOpen); i++) await sleep(100);

  let frozen = null;
  if (signal === "STOP") {
    // The frozen server wakes. It must find the lease taken, end itself, and come back waiting.
    const waitMore = Math.max(0, frozenFor * 1000 - (now() - t0));
    await sleep(waitMore);
    const before = inspect(serving.name);
    const tc = now();
    process.kill(pid, "SIGCONT");
    let endedAt = null;
    let waitingAt = null;
    for (let i = 0; i < 600 && waitingAt === null; i++) {
      const st = inspect(serving.name);
      if (endedAt === null && (st.pid !== pid || st.restarts > before.restarts)) endedAt = now();
      if (endedAt !== null && st.running && st.ip) {
        const h = await get(`http://${st.ip}:7700/api/health`);
        if (h.status === 200 && h.body?.waiting === true) waitingAt = now();
      }
      await sleep(100);
    }
    const said = execFileSync("sh", ["-c", `docker logs ${serving.name} 2>&1`], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).includes("another server now serves this database; stopping");
    frozen = {
      frozenForS: (tc - t0) / 1000,
      endedItselfAfterMs: endedAt === null ? null : Math.round(endedAt - tc),
      waitingAgainAfterMs: waitingAt === null ? null : Math.round(waitingAt - tc),
      saidWhy: said,
    };
    // Nothing it still held was written: the logs below are read after it woke.
    await sleep(1000);
  }

  // The logs as the server holds them now, against what each client was told before the stop.
  const report = [];
  for (let i = 0; i < drivers.length; i++) {
    const d = drivers[i];
    const log = await readLog(d.sessionId, me, projectId, token);
    const ids = log.map((e) => e.id);
    const told = held[i].told;
    const lostBefore = told.filter((id, at) => ids[at] !== id).length;
    const toldAll = d.events.map((e) => e.id);
    const lostAfter = toldAll.filter((id, at) => ids[at] !== id).length;
    let chain = true;
    for (let k = 1; k < log.length; k++)
      if (log[k].prev !== log[k - 1].id || log[k].seq !== log[k - 1].seq + 1) chain = false;
    const notes = log.filter(
      (e) => e.kind === "note.posted" && e.payload.text.startsWith("The server stopped while"),
    );
    // Where the new server began: the first thing it writes in a session it opens is that
    // the person who was there when the old one stopped is away. A turn open just before
    // that is one it had to pick up, and the note must be the next thing in the log.
    const boundary = log.findIndex((e, at) => at >= told.length && e.kind === "participant.left");
    let open = false;
    let openAtStop = false;
    log.forEach((e, at) => {
      if (at === boundary) openAtStop = open;
      if (e.kind === "agent.turn.started") open = true;
      if (e.kind === "agent.turn.ended") open = false;
    });
    const after = boundary < 0 ? null : log[boundary + 1];
    const saidFirst =
      after?.kind === "note.posted" && after.payload.text.startsWith("The server stopped while");
    report.push({
      session: d.sessionId,
      toldBeforeStop: told.length,
      lostOfThose: lostBefore,
      toldInAll: toldAll.length,
      lostInAll: lostAfter,
      inLogNow: log.length,
      chain,
      turnOpenAtStop: openAtStop,
      resumeNotes: notes.map((n) => n.payload.text),
      noteBeforeAnythingElse: saidFirst,
      turnOpenNow: open,
      errors: d.errors ?? [],
    });
  }

  let browser = null;
  if (seen) {
    // The page: when it said "Reconnecting", when it stopped saying so, and that the session
    // it shows has what was written after the takeover.
    await seen.page.waitForFunction(
      () => window.__seen.length >= 3 || !/Reconnecting/.test(document.body.innerText),
      null,
      { timeout: 60000 },
    );
    const marks = await seen.page.evaluate(() => window.__seen);
    const shown = marks.find((m) => m.re && m.at >= 0);
    const gone = marks.find((m) => !m.re && shown && m.at > shown.at);
    // The page holds what came after the takeover: its header names the turn the log ends on.
    const lastTurn = drivers[0].events.filter((e) => e.kind === "agent.turn.started").length;
    let caughtUp = false;
    try {
      await seen.page
        .getByText(new RegExp(`turn ${lastTurn}\\b`))
        .first()
        .waitFor({ timeout: 20000 });
      caughtUp = true;
    } catch {
      caughtUp = false;
    }
    browser = {
      reconnectingShownAfterMs: shown ? shown.at - wall0 : null,
      reconnectingGoneAfterMs: gone ? gone.at - wall0 : null,
      showsWhatCameAfter: caughtUp,
      reloaded: false,
    };
    if (args.shot || (!caughtUp && args.json))
      await seen.page.screenshot({ path: String(args.shot ?? `${args.json}.png`) });
    if (!caughtUp) browser.lookedFor = `turn ${lastTurn}`;
    await seen.browser.close();
  }
  for (const d of drivers) d.stop();

  const ms = (x) => (x === null || Number.isNaN(x) ? null : Math.round(x));
  const result = {
    signal: `SIG${signal}`,
    stopped: serving.name,
    tookOver: tookOver?.name ?? null,
    sessions,
    frontStoppedAnsweringAfterMs: ms(frontDownAt === null ? null : frontDownAt - t0),
    aServerServesAfterMs: ms(directReadyAt - t0),
    frontServesAfterMs: ms(frontReadyAt - t0),
    socketsDroppedAfterMs: {
      min: ms(Math.min(...socketsDropped)),
      max: ms(Math.max(...socketsDropped)),
    },
    socketsBackAfterMs: { min: ms(Math.min(...socketsBack)), max: ms(Math.max(...socketsBack)) },
    eventsToldBeforeStop: report.reduce((n, r) => n + r.toldBeforeStop, 0),
    eventsLost: report.reduce((n, r) => n + r.lostOfThose + r.lostInAll, 0),
    sessionsWithTurnOpenAtStop: report.filter((r) => r.turnOpenAtStop).length,
    ofThoseSayingSoInTheLog: report.filter((r) => r.turnOpenAtStop && r.noteBeforeAnythingElse)
      .length,
    whatTheySay: [...new Set(report.flatMap((r) => r.resumeNotes))],
    sessionsWithTurnStillOpen: report.filter((r) => r.turnOpenNow).length,
    chainsWhole: report.every((r) => r.chain),
    frozen,
    browser,
    perSession: report,
  };
  console.log(JSON.stringify({ ...result, perSession: undefined }, null, 2));
  for (const r of report)
    console.log(
      `${r.session}: told ${r.toldBeforeStop} before, ${r.toldInAll} in all, ${r.inLogNow} in the log, lost ${r.lostOfThose + r.lostInAll}, turn open at stop ${r.turnOpenAtStop}, notes ${r.resumeNotes.length}, open now ${r.turnOpenNow}${r.errors.length ? `, errors ${JSON.stringify(r.errors)}` : ""}`,
    );
  if (args.json) await fs.writeFile(String(args.json), JSON.stringify(result, null, 2));
  const ok =
    result.eventsLost === 0 &&
    result.chainsWhole &&
    result.sessionsWithTurnStillOpen === 0 &&
    result.ofThoseSayingSoInTheLog === result.sessionsWithTurnOpenAtStop &&
    (frozen === null ||
      (frozen.endedItselfAfterMs !== null && frozen.waitingAgainAfterMs !== null));
  console.log(ok ? "ok" : "NOT OK");
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
