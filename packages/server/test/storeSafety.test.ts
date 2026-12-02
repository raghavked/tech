/**
 * The database store is safe to run a company on (docs/20_hosting.md, "What the database
 * store promises"). On pg-mem, with a wrapper that can stall the database or take it away:
 *
 * - many documents written at once: none is lost to a refresh;
 * - a refresh reads only the documents that changed;
 * - nobody is told an event happened before the database has it;
 * - a database that goes away is waited for, the server answers 503 with Retry-After
 *   meanwhile, and it carries on without a restart when the database is back;
 * - a start that is still loading answers 503 with Retry-After, health included.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@henosis/kernel";
import { type Actor, DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { newDb } from "pg-mem";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HenosisServer } from "../src/server.js";
import { listenFirst } from "../src/standby.js";
import {
  durableSender,
  holdReply,
  isConnectionError,
  LogWriter,
  MirrorStore,
  type PgPool,
  PostgresStore,
  type Store,
  type StoreOp,
} from "../src/store/index.js";

const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function memPool(db: ReturnType<typeof newDb>): PgPool {
  const { Pool } = db.adapters.createPg();
  return new Pool() as unknown as PgPool;
}

async function until(pred: () => boolean, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await pause(10);
  }
  return pred();
}

/**
 * A database that can be stalled (every write waits until `resume`), taken away (every write
 * and ping fails the way a refused connection does) and made slow, and that counts what is
 * read from it.
 */
function controllable(inner: PostgresStore) {
  let down = false;
  let gate: Promise<void> | null = null;
  let open: () => void = () => {};
  let delay = 0;
  const reads = { docs: [] as string[], versions: 0, batches: 0, writes: 0 };
  const refused = () =>
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
  const write = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (gate) await gate;
    if (delay) await pause(delay);
    if (down) throw refused();
    reads.writes += 1;
    return fn();
  };
  const store: Store = {
    readLog: (k, id) => inner.readLog(k, id),
    readLogs: (k, ids) => inner.readLogs(k, ids),
    listLogs: (k) => inner.listLogs(k),
    readDoc: (n) => {
      reads.docs.push(n);
      return inner.readDoc(n);
    },
    listDocs: () => inner.listDocs(),
    docVersions: () => {
      reads.versions += 1;
      return inner.docVersions();
    },
    readDocVersioned: (n) => {
      reads.docs.push(n);
      return inner.readDocVersioned(n);
    },
    readDocs: () => inner.readDocs(),
    readBlobs: (after, limit) => inner.readBlobs(after, limit),
    writeLog: (k, id, log) => write(() => inner.writeLog(k, id, log)),
    createLog: (k, id, log) => write(() => inner.createLog(k, id, log)),
    appendEvents: (k, id, ev, br) => write(() => inner.appendEvents(k, id, ev, br)),
    deleteLog: (k, id) => write(() => inner.deleteLog(k, id)),
    writeDoc: (n, json) => write(() => inner.writeDoc(n, json)),
    putBlob: (s, h, c) => write(() => inner.putBlob(s, h, c)),
    batch: (ops: StoreOp[]) => {
      reads.batches += 1;
      return write(() => inner.batch(ops));
    },
    ping: () => write(() => inner.ping()),
    close: () => inner.close(),
  };
  return {
    store,
    reads,
    stall() {
      gate = new Promise<void>((r) => {
        open = r;
      });
    },
    resume() {
      gate = null;
      open();
    },
    away() {
      down = true;
    },
    back() {
      down = false;
    },
    slow(ms: number) {
      delay = ms;
    },
  };
}

async function database() {
  const db = newDb();
  const pg = new PostgresStore(memPool(db));
  await pg.ensureSchema();
  return { db, pg, ctl: controllable(pg) };
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe("documents written at once", () => {
  it("loses none of a hundred joins that each refresh, read and write the same document", async () => {
    const { db, ctl } = await database();
    // A round trip takes a moment, as it does to a real database: the refresh of one join
    // is reading while the write of another is still on its way.
    ctl.slow(1);
    const mirror = await MirrorStore.open(ctl.store);
    mirror.writeDoc("users", { members: [] });
    const join = async (i: number) => {
      await mirror.refreshDocs();
      // A request's body is read between the refresh and the write, so the write of one join
      // lands while the refresh of another is waiting. Without this the old mirror lost none.
      await pause(i % 3);
      const doc = mirror.readDoc("users") as { members: string[] };
      mirror.writeDoc("users", { members: [...doc.members, `person-${i}`] });
      // Answered only once the write is stored, as the server answers a request.
      await mirror.durable();
    };
    const people = Array.from({ length: 100 }, (_, i) => i);
    let next = 0;
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        while (next < people.length) await join(people[next++] as number);
      }),
    );
    await mirror.flush();
    expect((mirror.readDoc("users") as { members: string[] }).members).toHaveLength(100);
    const stored = (await new PostgresStore(memPool(db)).readDoc("users")) as {
      members: string[];
    };
    expect(new Set(stored.members).size).toBe(100);
    await mirror.close();
  });

  it("keeps a write made while a refresh waited, though the database still held the older copy", async () => {
    const { ctl } = await database();
    const mirror = await MirrorStore.open(ctl.store);
    mirror.writeDoc("invites", { uses: 1 });
    await mirror.flush();
    ctl.stall();
    mirror.writeDoc("invites", { uses: 2 });
    const refresh = mirror.refreshDocs();
    mirror.writeDoc("invites", { uses: 3 });
    expect(await refresh).toEqual([]);
    expect(mirror.readDoc("invites")).toEqual({ uses: 3 });
    ctl.resume();
    await mirror.flush();
    expect(await mirror.refreshDocs()).toEqual([]);
    expect(mirror.readDoc("invites")).toEqual({ uses: 3 });
    await mirror.close();
  });

  it("reads only the documents another process changed, and none when nothing did", async () => {
    const { db, ctl } = await database();
    const seed = new PostgresStore(memPool(db));
    for (const name of ["orgs", "users", "invites", "keys", "policy", "audit"])
      await seed.writeDoc(name, { name, n: 0 });
    const mirror = await MirrorStore.open(ctl.store);
    ctl.reads.docs.length = 0;
    expect(await mirror.refreshDocs()).toEqual([]);
    expect(await mirror.refreshDocs()).toEqual([]);
    // Two refreshes: two reads of the versions, and not one document.
    expect(ctl.reads.versions).toBe(2);
    expect(ctl.reads.docs).toEqual([]);
    // Another process (a command beside the server) writes one of them, and makes a new one.
    await seed.writeDoc("invites", { name: "invites", n: 1 });
    await seed.writeDoc("skills", { orgs: {} });
    expect((await mirror.refreshDocs()).sort()).toEqual(["invites", "skills"]);
    expect(ctl.reads.docs.sort()).toEqual(["invites", "skills"]);
    expect(mirror.readDoc("invites")).toEqual({ name: "invites", n: 1 });
    // What this process writes itself is not read back.
    ctl.reads.docs.length = 0;
    mirror.writeDoc("users", { name: "users", n: 5 });
    await mirror.flush();
    expect(await mirror.refreshDocs()).toEqual([]);
    expect(ctl.reads.docs).toEqual([]);
    await mirror.close();
  });

  it("counts a document's writes: each one is one version on", async () => {
    const { pg } = await database();
    expect(await pg.writeDoc("orgs", { a: 1 })).toBe(1);
    expect(await pg.writeDoc("orgs", { a: 2 })).toBe(2);
    expect(await pg.writeDoc("users", { b: 1 })).toBe(1);
    expect(await pg.docVersions()).toEqual(
      new Map([
        ["orgs", 2],
        ["users", 1],
      ]),
    );
    expect(await pg.readDocVersioned("orgs")).toEqual({ name: "orgs", json: { a: 2 }, version: 2 });
    expect(await pg.readDocVersioned("nope")).toBeNull();
  });
});

describe("nothing is told before it is stored", () => {
  it("says so while a write is on its way, and counts what a host still holds for its next flush", async () => {
    const { pg, ctl } = await database();
    const mirror = await MirrorStore.open(ctl.store);
    expect(mirror.durable()).toBeNull();
    ctl.stall();
    const s = Session.create("s1", "Sample", DEFAULT_SESSION_POLICY);
    s.join("main", ana, "owner");
    const writer = new LogWriter(mirror, "session", "s1");
    // The host has an event and will flush in a moment: that alone is "not stored yet".
    writer.touch();
    const told = mirror.durable();
    expect(told).not.toBeNull();
    let heard = false;
    void told?.then(() => {
      heard = true;
    });
    await pause(30);
    expect(heard).toBe(false);
    writer.flush(s.log.serialize());
    await pause(30);
    // Handed over, and the database has not answered: still nobody is told.
    expect(heard).toBe(false);
    expect(await pg.readLog("session", "s1")).toBeNull();
    ctl.resume();
    expect(await until(() => heard)).toBe(true);
    expect((await pg.readLog("session", "s1"))?.events.main?.length).toBe(2);
    expect(mirror.durable()).toBeNull();
    await mirror.close();
  });

  it("stores a burst as one batch with one commit, the last write of a document standing for the ones before", async () => {
    const { pg, ctl } = await database();
    const mirror = await MirrorStore.open(ctl.store);
    const s = Session.create("s1", "Sample", DEFAULT_SESSION_POLICY);
    mirror.createLog("session", "s1", s.log.serialize());
    for (let i = 1; i <= 5; i++) mirror.writeDoc("users", { n: i });
    mirror.writeDoc("orgs", { orgs: [] });
    await mirror.flush();
    expect(ctl.reads.batches).toBe(1);
    expect(ctl.reads.writes).toBe(1);
    expect(await pg.readDoc("users")).toEqual({ n: 5 });
    // Five writes here, one in the database.
    expect((await pg.docVersions()).get("users")).toBe(1);
    expect(await pg.listLogs("session")).toEqual(["s1"]);
    await mirror.close();
  });

  it("a client hears its note only once the database has it, and a request that changes something is answered then", async () => {
    const { pg, ctl } = await database();
    const root = mkdtempSync(join(tmpdir(), "henosis-safe-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const server = new HenosisServer({
      root,
      store: await MirrorStore.open(ctl.store),
      model: new ScriptedModel(),
      tools: defaultTools(),
    });
    cleanup.push(() => server.close());
    const port = await server.listen(0);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    cleanup.push(() => ws.terminate());
    const heard: { type: string; event?: { kind: string; payload: { text?: string } } }[] = [];
    ws.on("message", (raw) => heard.push(JSON.parse(raw.toString())));
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "join", sessionId: "s1", actor: ana, branch: "main" }));
    expect(await until(() => heard.some((m) => m.type === "snapshot"))).toBe(true);
    const noted = (text: string) =>
      heard.some((m) => m.event?.kind === "note.posted" && m.event.payload.text === text);

    ctl.stall();
    ws.send(JSON.stringify({ type: "note", text: "is this kept?" }));
    // The stalled database: the note is in the server's memory and nobody is told.
    await pause(300);
    expect(noted("is this kept?")).toBe(false);
    const stored = async () =>
      ((await pg.readLog("session", "s1"))?.events.main ?? []).some(
        (e) => e.kind === "note.posted",
      );
    expect(await stored()).toBe(false);
    // A request that changes something waits the same way.
    let answered: number | null = null;
    void fetch(`http://127.0.0.1:${port}/api/notifications?user=ana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [] }),
    }).then((r) => {
      answered = r.status;
    });
    await pause(300);
    expect(answered).toBeNull();
    ctl.resume();
    expect(await until(() => noted("is this kept?"))).toBe(true);
    expect(await stored()).toBe(true);
    expect(await until(() => answered !== null)).toBe(true);
  });
});

describe("a write the database refuses", () => {
  it("is found in its batch and reported, and the writes beside it are stored", async () => {
    const { db, pg, ctl } = await database();
    const conflicts: string[] = [];
    const mirror = await MirrorStore.open(ctl.store, {
      onConflict: (e) => conflicts.push(e.message),
      retryMs: 1,
    });
    // Another process made a session of this id after the mirror loaded.
    const theirs = Session.create("s1", "Theirs", DEFAULT_SESSION_POLICY).log.serialize();
    await new PostgresStore(memPool(db)).createLog("session", "s1", theirs);
    const ours = Session.create("s1", "Ours", DEFAULT_SESSION_POLICY).log.serialize();
    mirror.createLog("session", "s1", ours);
    mirror.writeDoc("orgs", { orgs: ["acme"] });
    await mirror.flush();
    expect(conflicts).toEqual(["the store already holds a session log called s1"]);
    expect(await pg.readDoc("orgs")).toEqual({ orgs: ["acme"] });
    expect((await pg.readLog("session", "s1"))?.events.main?.[0]?.id).toBe(
      theirs.events.main?.[0]?.id,
    );
    await mirror.close();
  });

  it("is not what a log sent twice is: a write whose answer was lost is sent again", async () => {
    const { pg } = await database();
    const log = Session.create("s1", "Once", DEFAULT_SESSION_POLICY).log.serialize();
    await pg.createLog("session", "s1", log);
    await pg.createLog("session", "s1", log);
    expect((await pg.readLog("session", "s1"))?.events.main).toHaveLength(1);
    const other = Session.create("s1", "Another", DEFAULT_SESSION_POLICY).log.serialize();
    await expect(pg.createLog("session", "s1", other)).rejects.toThrow(/already holds/);
  });

  it("three times though it answered stops the server through onFailed", async () => {
    const { pg } = await database();
    const failed: string[] = [];
    const broken: Store = {
      readLog: (k, id) => pg.readLog(k, id),
      listLogs: (k) => pg.listLogs(k),
      readDoc: (n) => pg.readDoc(n),
      listDocs: () => pg.listDocs(),
      writeLog: (k, id, log) => pg.writeLog(k, id, log),
      appendEvents: (k, id, ev, br) => pg.appendEvents(k, id, ev, br),
      writeDoc: () => Promise.reject(new Error("value too long for type")),
      close: () => pg.close(),
    };
    const mirror = await MirrorStore.open(broken, {
      onFailed: (e) => failed.push(e.message),
      retryMs: 1,
    });
    mirror.writeDoc("orgs", { orgs: [] });
    await expect(mirror.flush()).rejects.toThrow(/value too long/);
    expect(failed).toEqual(["value too long for type"]);
    expect(mirror.away()).toBe(false);
    await mirror.close();
  });
});

describe("an answer that waits for the database", () => {
  /** A one-route server whose answer is held on a store that says "not stored yet" for `ms`. */
  async function held(ms: number | null, waitMs: number) {
    const store = {
      durable: () => (ms === null ? new Promise<void>(() => {}) : pause(ms).then(() => {})),
    };
    const http = createHttpServer((req, res) => {
      if (req.method !== "GET") holdReply(res, store, waitMs);
      res.setHeader("x-route", "ran");
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ made: true }));
      if (req.method === "GET") return;
      // A route that answers twice (an error after its answer) is still answered once.
      if (!res.headersSent) res.writeHead(500);
      res.end("again");
    });
    cleanup.push(() => new Promise<void>((r) => http.close(() => r())));
    const port = await new Promise<number>((r) =>
      http.listen(0, "127.0.0.1", () => {
        const a = http.address();
        r(typeof a === "object" && a ? a.port : 0);
      }),
    );
    return `http://127.0.0.1:${port}/`;
  }

  it("is sent as the route wrote it once the store has the change", async () => {
    const url = await held(40, 2000);
    const t0 = Date.now();
    const res = await fetch(url, { method: "POST" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
    expect(res.status).toBe(201);
    expect(res.headers.get("x-route")).toBe("ran");
    expect(await res.json()).toEqual({ made: true });
    // A read is not held.
    const read = await fetch(url);
    expect(read.status).toBe(201);
  });

  it("becomes 503 with Retry-After when the store does not get there in time", async () => {
    const url = await held(null, 60);
    const res = await fetch(url, { method: "POST" });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
    expect(await res.json()).toEqual({
      error: "The database is not answering. Try again in a moment.",
    });
  });

  it("keeps the order of what a socket is sent, each message after the store has what it tells", async () => {
    let stored: () => void = () => {};
    let pending: Promise<void> | null = null;
    const sent: string[] = [];
    const out = durableSender({ durable: () => pending }, (data) => sent.push(data));
    out("a");
    await pause(5);
    expect(sent).toEqual(["a"]);
    pending = new Promise<void>((r) => {
      stored = r;
    });
    out("b");
    out("c");
    let closed = false;
    out.after(() => {
      closed = true;
    });
    await pause(20);
    expect(sent).toEqual(["a"]);
    expect(closed).toBe(false);
    pending = null;
    stored();
    await pause(5);
    expect(sent).toEqual(["a", "b", "c"]);
    expect(closed).toBe(true);
    // A store that writes as it is called: the sender is the plain one.
    const plain: string[] = [];
    durableSender({}, (data) => plain.push(data))("now");
    expect(plain).toEqual(["now"]);
  });
});

describe("a database that goes away", () => {
  it("is waited for: the write is tried again until it lands, and the mirror says away meanwhile", async () => {
    const { pg, ctl } = await database();
    const lines: string[] = [];
    const mirror = await MirrorStore.open(ctl.store, { log: (l) => lines.push(l), retryMs: 5 });
    ctl.away();
    mirror.writeDoc("orgs", { orgs: ["acme"] });
    const s = Session.create("s1", "Sample", DEFAULT_SESSION_POLICY);
    mirror.createLog("session", "s1", s.log.serialize());
    expect(await until(() => mirror.away())).toBe(true);
    await pause(60);
    expect(await pg.readDoc("orgs")).toBeNull();
    expect(mirror.durable()).not.toBeNull();
    ctl.back();
    await mirror.flush();
    expect(mirror.away()).toBe(false);
    expect(await pg.readDoc("orgs")).toEqual({ orgs: ["acme"] });
    expect(await pg.listLogs("session")).toEqual(["s1"]);
    expect(lines[0]).toMatch(/^store: the database is not answering .*ECONNREFUSED/);
    expect(lines.at(-1)).toBe("store: the database is answering again");
    expect(lines.some((l) => l.includes("write failed"))).toBe(false);
    await mirror.close();
  });

  it("is noticed with nothing to write (a pooled connection broke), and found again by asking", async () => {
    const { ctl } = await database();
    const mirror = await MirrorStore.open(ctl.store, { retryMs: 5 });
    ctl.away();
    mirror.trouble(
      Object.assign(new Error("terminating connection due to administrator command"), {
        code: "57P01",
      }),
    );
    expect(mirror.away()).toBe(true);
    await pause(40);
    expect(mirror.away()).toBe(true);
    ctl.back();
    expect(await until(() => !mirror.away())).toBe(true);
    await mirror.close();
  });

  it("does not end the process when the pool reports a broken connection", async () => {
    let listener: ((err: Error) => void) | null = null;
    const pool = {
      query: async () => ({ rows: [] }),
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
      end: async () => {},
      on: (event: "error", fn: (err: Error) => void) => {
        if (event === "error") listener = fn;
      },
    } satisfies PgPool;
    const store = new PostgresStore(pool);
    // `pg` throws from the event loop when nobody listens; the store always does.
    expect(listener).not.toBeNull();
    const told: Error[] = [];
    store.onPoolError = (err) => told.push(err);
    const broke = Object.assign(new Error("terminating connection due to administrator command"), {
      code: "57P01",
    });
    (listener as unknown as (err: Error) => void)(broke);
    expect(told).toEqual([broke]);
    expect(isConnectionError(broke)).toBe(true);
    expect(isConnectionError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    // The database answering "no" is not the database being away.
    expect(isConnectionError(Object.assign(new Error("duplicate key"), { code: "23505" }))).toBe(
      false,
    );
    expect(isConnectionError(new Error("value too long"))).toBe(false);
  });

  it("the server answers 503 with Retry-After while it is away, health included, and carries on when it is back", async () => {
    const { pg, ctl } = await database();
    const root = mkdtempSync(join(tmpdir(), "henosis-away-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const mirror = await MirrorStore.open(ctl.store, { retryMs: 5 });
    const server = new HenosisServer({
      root,
      store: mirror,
      model: new ScriptedModel(),
      tools: defaultTools(),
    });
    cleanup.push(() => server.close());
    const port = await server.listen(0);
    const health = () => fetch(`http://127.0.0.1:${port}/api/health`);
    expect((await health()).status).toBe(200);
    ctl.away();
    // Something is written while the database is away: the host notices on its own.
    server.host("s1", "Kept");
    expect(await until(() => mirror.away())).toBe(true);
    const down = await health();
    expect(down.status).toBe(503);
    expect(down.headers.get("retry-after")).toBe("2");
    expect(await down.json()).toEqual({
      ok: false,
      database: "away",
      error: "The database is not answering. Try again in a moment.",
    });
    const me = await fetch(`http://127.0.0.1:${port}/api/me?user=ana`);
    expect(me.status).toBe(503);
    expect(me.headers.get("retry-after")).toBe("2");
    // Back: the same process answers, and what was written meanwhile is in the database.
    ctl.back();
    expect(await until(() => !mirror.away())).toBe(true);
    expect((await health()).status).toBe(200);
    await mirror.flush();
    expect(await pg.listLogs("session")).toContain("s1");
  });
});

describe("a server that is still loading", () => {
  it("listens at once and answers 503 with Retry-After and one sentence until it is ready", async () => {
    const standby = await listenFirst(0);
    cleanup.push(() => new Promise<void>((r) => standby.http.close(() => r())));
    const url = `http://127.0.0.1:${standby.port}`;
    for (const path of ["/api/health", "/health", "/api/me", "/api/projects/default"]) {
      const res = await fetch(`${url}${path}`);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("2");
      expect(await res.json()).toEqual({
        ok: false,
        loading: true,
        error: "The server is still loading. Try again in a moment.",
      });
    }
    // A socket is refused the same way, not left hanging.
    const refusal = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${standby.port}/ws`);
      ws.on("unexpected-response", (_req, res) => resolve(String(res.statusCode)));
      ws.on("error", (err) => resolve(err.message));
      ws.on("open", () => resolve("open"));
    });
    expect(refusal).toMatch(/503/);

    const root = mkdtempSync(join(tmpdir(), "henosis-standby-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
    cleanup.push(() => server.close());
    server.attach(standby.http);
    standby.ready();
    const up = await fetch(`${url}/api/health`);
    expect(up.status).toBe(200);
    expect(((await up.json()) as { ok: boolean }).ok).toBe(true);
    const ws = new WebSocket(`ws://127.0.0.1:${standby.port}/ws`);
    cleanup.push(() => ws.terminate());
    await new Promise<void>((r) => ws.once("open", () => r()));
  });
});
