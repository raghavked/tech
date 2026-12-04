/**
 * A standby that takes over (docs/28_private_cloud.md, "Standby"). A second server waits while
 * the first serves the database, says so on its health route and answers nothing else, takes
 * the store when the first is gone, and carries on the turn that was running: from the log,
 * with a note in the session that says what is run again. The lease is counted on the
 * database's clock, so two machines whose clocks disagree do not take the store from each other.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReplay, fold, Session, type SessionState } from "@henosis/kernel";
import type { Actor, ClientMessage, ServerMessage, SessionEvent } from "@henosis/protocol";
import { defaultTools, ScriptedModel, type ToolRegistry } from "@henosis/runner";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HenosisServer } from "../src/server.js";
import { listenFirst } from "../src/standby.js";
import {
  type LeaseHost,
  MirrorStore,
  type PgPool,
  PostgresStore,
  StoreBusyError,
  StoreLease,
} from "../src/store/index.js";

async function database(): Promise<() => PostgresStore> {
  const db = newDb();
  const open = () => {
    const { Pool } = db.adapters.createPg();
    return new PostgresStore(new Pool() as unknown as PgPool);
  };
  await open().ensureSchema();
  return open;
}

/** A mirror under a lease, with every write checked against it in the database (open.ts). */
async function mirrorUnder(
  pg: PostgresStore,
  lease: StoreLease,
  onConflict: () => void = () => {},
): Promise<MirrorStore> {
  pg.fence = { name: lease.name, holder: lease.holder };
  return MirrorStore.open(pg, { lease, onConflict });
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };

/** A browser, as far as the protocol goes: it keeps what it was told and folds it. */
class Client {
  ws: WebSocket;
  events: SessionEvent[] = [];
  state: SessionState | null = null;
  messages: ServerMessage[] = [];
  beats = 0;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString()) as ServerMessage | { type: "beat" };
      if (m.type === "beat") {
        this.beats += 1;
        return;
      }
      this.messages.push(m);
      if (m.type === "snapshot") {
        const last = this.events[this.events.length - 1];
        const first = m.events[0];
        if (this.state && last && (!first || first.seq === last.seq + 1)) {
          this.state = fold(m.events, this.state);
          this.events = [...this.events, ...m.events];
        } else {
          this.state = fold(m.events);
          this.events = [...m.events];
        }
      }
      if (m.type === "event" && this.state) {
        this.state = fold([m.event], this.state);
        this.events.push(m.event);
        if (m.event.kind === "approval.requested")
          this.send({ type: "vote", approvalId: m.event.payload.approvalId, vote: "approve" });
      }
    });
  }
  open(): Promise<void> {
    return new Promise((r) => this.ws.once("open", () => r()));
  }
  send(m: ClientMessage): void {
    this.ws.send(JSON.stringify(m));
  }
  async until(pred: (c: Client) => boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred(this)) return;
      await pause(20);
    }
    throw new Error("timeout waiting for the client");
  }
}

/** The default tools with `workspace.write` counted, and held for ever while `hang()` says so. */
function countedTools(count: { runs: number }, hang: () => boolean): ToolRegistry {
  const tools = defaultTools();
  const write = tools.get("workspace.write");
  if (!write) throw new Error("no workspace.write");
  tools.register({
    ...write,
    run: (args, ctx) => {
      count.runs += 1;
      if (hang()) return new Promise(() => {});
      return write.run(args, ctx);
    },
  });
  return tools;
}

describe("a standby waits for the store", () => {
  it("waits while the holder lives, says so once, and takes the store within a moment of its end", async () => {
    const open = await database();
    let clock = 1_000_000;
    const now = () => clock;
    let lost = 0;
    const a = await StoreLease.acquire(open(), {
      ttlMs: 9000,
      now,
      onLost: () => {
        lost += 1;
      },
    });
    let waiting = 0;
    let polls = 0;
    let done = false;
    const standby = StoreLease.acquire(open(), {
      ttlMs: 9000,
      patient: true,
      now,
      onWaiting: () => {
        waiting += 1;
      },
      // Each poll is a second later; the holder renews every third second while it lives.
      sleep: async (ms) => {
        polls += 1;
        clock += ms;
        if (polls <= 12 && polls % 3 === 0) await a.holds();
        await pause(1);
      },
    }).then((lease) => {
      done = true;
      return lease;
    });
    // A plain second process would have given up at the holder's first renewal; a standby is
    // still there twelve polls later, and has said "waiting" once.
    while (polls < 12) await pause(2);
    expect(done).toBe(false);
    expect(waiting).toBe(1);
    // The holder is gone (it renews nothing more): the standby has the store when the lease ends.
    const diedAt = clock;
    const b = await standby;
    expect(await b.holds()).toBe(true);
    expect(clock - diedAt).toBeLessThanOrEqual(9000 + 1000);
    expect(waiting).toBe(1);
    // The old holder wakes up, finds the lease taken, and is told to stop.
    expect(await a.holds()).toBe(false);
    expect(lost).toBe(1);
    await b.release();
  });

  it("stops waiting when it is cancelled, and a server that is not a standby still gives up", async () => {
    const open = await database();
    const a = await StoreLease.acquire(open(), { ttlMs: 60_000 });
    let cancelled = false;
    const waiter = StoreLease.acquire(open(), {
      ttlMs: 60_000,
      patient: true,
      cancelled: () => cancelled,
      sleep: () => pause(5),
    }).catch((err: unknown) => err);
    await pause(40);
    cancelled = true;
    expect(await waiter).toBeInstanceOf(StoreBusyError);
    await expect(StoreLease.acquire(open(), { ttlMs: 60_000, waitMs: 0 })).rejects.toBeInstanceOf(
      StoreBusyError,
    );
    await a.release();
  });

  it("counts the lease on the database's clock: a standby whose own clock runs an hour ahead does not take a live server's store", async () => {
    const open = await database();
    // The database's clock, and two machines: one in step with it, one an hour ahead.
    let db = 5_000_000;
    const withClock = (pg: PostgresStore): LeaseHost => ({
      tryLease: (n, h, t, at) => pg.tryLease(n, h, t, at),
      renewLease: (n, h, t, at) => pg.renewLease(n, h, t, at),
      releaseLease: (n, h) => pg.releaseLease(n, h),
      clock: async () => db,
    });
    const a = await StoreLease.acquire(withClock(open()), { ttlMs: 15_000, now: () => db });
    const ahead = () => db + 3_600_000;
    const early = await StoreLease.acquire(withClock(open()), {
      ttlMs: 15_000,
      waitMs: 0,
      now: ahead,
    }).catch((err: unknown) => err);
    // On its own clock the lease ran out an hour ago; on the database's it has 15 seconds left.
    expect(early).toBeInstanceOf(StoreBusyError);
    expect(await a.holds()).toBe(true);
    // The holder is gone and the lease ends on the database's clock: now the standby has it,
    // and what it wrote as the lease's end is the database's time, not its own.
    db += 15_001;
    const pg = open();
    const b = await StoreLease.acquire(withClock(pg), { ttlMs: 15_000, waitMs: 0, now: ahead });
    expect(await b.holds()).toBe(true);
    const row = await pg.tryLease("server", "someone-else", 15_000, db);
    expect(row.held).toBe(false);
    expect(row.until).toBe(db + 15_000);
    await b.release();
  });

  it("a renewal interval is a third of the lease, and never more than half of it", async () => {
    const open = await database();
    const renewEvery = async (ttlMs: number, renewMs?: number) => {
      const lease = await StoreLease.acquire(open(), {
        ttlMs,
        renewMs,
        name: `l${ttlMs}-${renewMs}`,
      });
      const every = (lease as unknown as { renewMs: number }).renewMs;
      await lease.release();
      return every;
    };
    expect(await renewEvery(15_000)).toBe(5000);
    expect(await renewEvery(6000)).toBe(2000);
    expect(await renewEvery(6000, 1000)).toBe(1000);
    expect(await renewEvery(6000, 5900)).toBe(3000);
  });
});

describe("what a standby answers", () => {
  it("is alive on its health route while it waits, ready nowhere, and answers nothing else", async () => {
    const standby = await listenFirst(0);
    const base = `http://127.0.0.1:${standby.port}`;
    try {
      // Loading, as before: 503 everywhere, health included.
      expect((await fetch(`${base}/api/health`)).status).toBe(503);
      expect((await fetch(`${base}/api/ready`)).status).toBe(503);
      standby.waiting(true);
      for (const path of ["/api/health", "/health"]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, serving: false, waiting: true });
      }
      for (const path of ["/api/ready", "/api/me", "/api/rail", "/api/projects/default"]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(503);
        expect(res.headers.get("retry-after")).toBe("2");
        const body = (await res.json()) as { ok: boolean; serving: boolean; error: string };
        expect(body.ok).toBe(false);
        expect(body.serving).toBe(false);
        expect(body.error).toBe(
          "This server is a standby: another server is serving the store. Try again in a moment.",
        );
      }
      // A websocket is refused, so a client that dialled the standby dials again.
      const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
      const refused = await new Promise<string>((r) => {
        ws.once("error", (err) => r(err.message));
        ws.once("open", () => r("open"));
      });
      expect(refused).toMatch(/503/);
      // The wait is over and the store is read: loading again, then the server answers.
      standby.waiting(false);
      expect((await fetch(`${base}/api/health`)).status).toBe(503);
    } finally {
      standby.http.close();
    }
  });

  it("a serving server says ready, answers a beat, and says neither once the store is another's", async () => {
    const open = await database();
    const root = mkdtempSync(join(tmpdir(), "henosis-standby-"));
    let clock = 1_000_000;
    const now = () => clock;
    const lease = await StoreLease.acquire(open(), { ttlMs: 60_000, now });
    const store = await MirrorStore.open(open(), { lease });
    const listener = await listenFirst(0);
    const server = new HenosisServer({
      root,
      store,
      model: new ScriptedModel(),
      tools: defaultTools(),
      // Where people sign in the route is still open: a load balancer has no account.
      auth: { mode: "accounts" },
      tenancy: "workspaces",
    });
    try {
      server.attach(listener.http);
      listener.ready();
      const base = `http://127.0.0.1:${listener.port}`;
      const ready = await fetch(`${base}/api/ready`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toEqual({ ok: true, serving: true });
      const health = (await (await fetch(`${base}/api/health`)).json()) as { serving: boolean };
      expect(health.serving).toBe(true);
      const c = new Client(`${base.replace("http", "ws")}/ws`);
      await c.open();
      c.ws.send('{"type":"beat"}');
      await c.until((x) => x.beats === 1);
      // Frozen past its lease; the standby took the store meanwhile.
      clock += 61_000;
      const other = await StoreLease.acquire(open(), { ttlMs: 60_000, waitMs: 0, now });
      const gone = await fetch(`${base}/api/ready`);
      expect(gone.status).toBe(503);
      expect(gone.headers.get("retry-after")).toBe("2");
      const closed = new Promise<number>((r) => c.ws.once("close", (code) => r(code)));
      c.ws.send('{"type":"beat"}');
      expect(await closed).toBe(1013);
      expect(c.beats).toBe(1);
      await other.release();
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a server that lost the store writes nothing more", () => {
  it("the database refuses the writes of a server whose lease another took, queued or new", async () => {
    const open = await database();
    let clock = 1_000_000;
    const now = () => clock;
    let refused = 0;
    const leaseA = await StoreLease.acquire(open(), { ttlMs: 60_000, now });
    const a = await mirrorUnder(open(), leaseA, () => {
      refused += 1;
    });
    const event = (seq: number, text: string) =>
      ({
        id: `e${seq}-${text}`,
        prev: null,
        seq,
        branch: "main",
        ts: seq,
        actor: "ana",
        kind: "note.posted",
        payload: { text },
      }) as never;
    a.appendEvents("session", "s1", [event(0, "first")]);
    a.writeDoc("notes", { v: 1 });
    await a.flush();
    expect(refused).toBe(0);

    // Frozen past its lease: the standby takes the store and reads it.
    clock += 61_000;
    const leaseB = await StoreLease.acquire(open(), { ttlMs: 60_000, waitMs: 0, now });
    const b = await mirrorUnder(open(), leaseB);
    expect(b.readDoc("notes")).toEqual({ v: 1 });

    // It wakes with something still to write, before it has looked at its lease again.
    a.appendEvents("session", "s1", [event(1, "late")]);
    a.writeDoc("notes", { v: 2 });
    await a.flush().catch(() => {});
    expect(refused).toBeGreaterThan(0);

    // The database holds neither, and the server that serves writes at the same place.
    const check = open();
    expect((await check.readLog("session", "s1"))?.events.main?.map((e) => e.id)).toEqual([
      "e0-first",
    ]);
    expect(await check.readDoc("notes")).toEqual({ v: 1 });
    b.appendEvents("session", "s1", [event(1, "theirs")]);
    b.writeDoc("notes", { v: 3 });
    await b.flush();
    expect((await check.readLog("session", "s1"))?.events.main?.map((e) => e.id)).toEqual([
      "e0-first",
      "e1-theirs",
    ]);
    expect(await check.readDoc("notes")).toEqual({ v: 3 });
    await b.close();
    await a.close().catch(() => {});
  });
});

describe("a takeover while a turn is running", () => {
  it("loses nothing a browser was told, resumes the turn from the log, and says in the session what is run again", async () => {
    const open = await database();
    const rootA = mkdtempSync(join(tmpdir(), "henosis-takeover-a-"));
    const rootB = mkdtempSync(join(tmpdir(), "henosis-takeover-b-"));
    let clock = 1_000_000;
    const now = () => clock;
    const writes = { runs: 0 };
    let dead = false;
    let lostA = 0;
    let refusedA = 0;

    // The first server: it serves, and its first file write never comes back (the process
    // "dies" in the middle of it).
    const leaseA = await StoreLease.acquire(open(), {
      ttlMs: 60_000,
      now,
      onLost: () => {
        lostA += 1;
      },
    });
    const serverA = new HenosisServer({
      root: rootA,
      store: await mirrorUnder(open(), leaseA, () => {
        refusedA += 1;
      }),
      model: new ScriptedModel(),
      tools: countedTools(writes, () => !dead),
    });
    const portA = await serverA.listen(0);

    // The standby, started beside it: it waits.
    let waiting = 0;
    const leaseB = StoreLease.acquire(open(), {
      ttlMs: 60_000,
      patient: true,
      now,
      onWaiting: () => {
        waiting += 1;
      },
      sleep: async () => {
        // The holder renews while it lives; the standby asks again a moment later.
        if (!dead) await leaseA.holds();
        if (!dead) clock += 25_000;
        await pause(10);
      },
    });

    let serverB: HenosisServer | null = null;
    const browser = new Client(`ws://127.0.0.1:${portA}/ws`);
    try {
      await browser.open();
      browser.send({ type: "join", sessionId: "t1", actor: ana, branch: "main" });
      await browser.until((c) => c.state !== null);
      browser.send({ type: "directive", input: { text: "Build a greeter" } });
      // The turn runs up to the write that hangs. Everything the browser holds by then it was
      // told only after the database had it.
      await browser.until(() => writes.runs === 1);
      await pause(150);
      expect(waiting).toBe(1);
      const told = browser.events.map((e) => e.id);
      const lastSeq = browser.events[browser.events.length - 1]?.seq ?? -1;
      expect(browser.state?.currentTurn).not.toBeNull();
      const begun = browser.events.filter((e) => e.kind === "agent.tool.requested").length;
      const finished = browser.events.filter((e) => e.kind === "agent.tool.completed").length;
      expect(begun - finished).toBe(1);

      // The first server stops renewing (it is frozen, or gone). Its lease runs out and the
      // standby has the store.
      dead = true;
      clock += 61_000;
      const lease = await leaseB;
      const tools = countedTools(writes, () => false);
      serverB = new HenosisServer({
        root: rootB,
        store: await mirrorUnder(open(), lease),
        model: new ScriptedModel(),
        tools,
      });
      const portB = await serverB.listen(0);

      // The frozen one wakes: it finds the lease taken, serves nothing and lets its sockets go.
      const dropped = new Promise<number>((r) => browser.ws.once("close", (code) => r(code)));
      browser.ws.send('{"type":"beat"}');
      expect(await dropped).toBe(1013);
      expect(lostA).toBe(1);
      // What it still wanted to write (the browser leaving) is refused by the database.
      await pause(100);
      expect(refusedA).toBeGreaterThan(0);

      // The browser dials again, to the server that serves now, from the last event it holds.
      const again = new Client(`ws://127.0.0.1:${portB}/ws`);
      again.events = [...browser.events];
      again.state = browser.state;
      await again.open();
      again.send({
        type: "join",
        sessionId: "t1",
        actor: ana,
        branch: "main",
        sinceSeq: lastSeq,
        attempt: 1,
      } as ClientMessage);
      await again.until((c) => c.messages.some((m) => m.type === "snapshot"));
      const snap = again.messages.find((m) => m.type === "snapshot");
      if (snap?.type !== "snapshot") throw new Error("no snapshot");
      expect(snap.reconnect?.resumed).toBe(true);
      expect(snap.events.every((e) => e.seq > lastSeq)).toBe(true);

      // The turn carries on by itself and ends; the goal is met.
      await again.until(
        (c) => c.state?.currentTurn === null && (c.state?.turns.length ?? 0) > 0,
        15_000,
      );
      const host = serverB.host("t1");
      const log = host.session.events("main");
      // Nothing the browser was told is missing or different: the new log begins with it.
      expect(log.slice(0, told.length).map((e) => e.id)).toEqual(told);
      // Then the new server marks the person who was there when the old one stopped as away,
      // and the next thing is the note, by the agent, that names the call run again.
      expect(log[told.length]?.kind).toBe("participant.left");
      const note = log[told.length + 1];
      expect(note?.kind).toBe("note.posted");
      if (note?.kind !== "note.posted") throw new Error("no note");
      expect(note.payload.text).toBe(
        "The server stopped while this turn was running. The turn carries on from the log. workspace.write had begun and left no result, and is run again now: what it does outside this session may happen twice. A call that needs approval is asked for again first. 1 tool call had been decided and not begun, and is run now, once.",
      );
      // The call that hung ran once more, on the new server; each later call ran once.
      const calls = log.filter((e) => e.kind === "agent.tool.requested").length;
      const results = log.filter((e) => e.kind === "agent.tool.completed").length;
      expect(results).toBe(calls - 1);
      const writesAsked = log.filter(
        (e) => e.kind === "agent.tool.requested" && e.payload.call.name === "workspace.write",
      ).length;
      expect(writes.runs).toBe(writesAsked);
      const st = host.session.state();
      expect(st.turns.some((t) => t.reason === "done")).toBe(true);
      expect(Object.keys(st.workspace).some((p) => p.includes("greeter"))).toBe(true);
      expect(host.session.log.verify()).toEqual({ ok: true });
      // What the browser folded from "what it held, then what came after" is the log's state.
      expect(again.events.map((e) => e.id)).toEqual(log.map((e) => e.id));

      // And the database holds it: a third reader folds the same log.
      await serverB.close();
      serverB = null;
      const stored = await open().readLog("session", "t1");
      if (!stored) throw new Error("no stored log");
      const replay = Session.fromSerialized(stored as never);
      expect(checkReplay(replay.log, "main").ok).toBe(true);
      expect((stored.events.main ?? []).map((e) => e.id)).toEqual(log.map((e) => e.id));
    } finally {
      dead = true;
      browser.ws.terminate();
      await serverB?.close();
      await serverA.close();
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  }, 30_000);
});
