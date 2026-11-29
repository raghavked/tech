/**
 * More than one process on one store. A database is served by one process at a time (the
 * lease, store/lease.ts); where two write anyway, neither replaces what the other stored, a
 * session id one workspace holds is not taken over through another instance, and a document
 * is changed as it is now, not as it was when a slow request arrived.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChainEvent } from "@henosis/kernel";
import { defaultTools, type KeyCheck, type Model, ScriptedModel } from "@henosis/runner";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HenosisServer } from "../src/server.js";
import {
  FileStore,
  LogWriter,
  MirrorStore,
  mirrorWithLease,
  type PgPool,
  PostgresStore,
  StoreBusyError,
  StoreConflictError,
  StoreLease,
} from "../src/store/index.js";

const ACME_KEY = "sk-ant-api03-ACMEACMEACMEACMEACMEACMEACMEACME-acme";
const BETA_KEY = "sk-ant-api03-BETABETABETABETABETABETABETABETA-beta";

async function database(): Promise<() => PostgresStore> {
  const db = newDb();
  const open = () => {
    const { Pool } = db.adapters.createPg();
    return new PostgresStore(new Pool() as unknown as PgPool);
  };
  await open().ensureSchema();
  return open;
}

const event = (seq: number, id: string, text: string): ChainEvent =>
  ({
    id,
    prev: null,
    seq,
    branch: "main",
    ts: seq,
    actor: "ana",
    kind: "message.posted",
    payload: { text },
  }) as unknown as ChainEvent;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("one process serves a database at a time", () => {
  it("a second process does not open a store a live one holds, and takes it once that one is gone", async () => {
    const open = await database();
    let clock = 1_000_000;
    const now = () => clock;
    const sleep = async (ms: number) => {
      clock += ms;
    };
    let lostA = 0;
    const a = await StoreLease.acquire(open(), {
      ttlMs: 60_000,
      now,
      sleep,
      onLost: () => {
        lostA += 1;
      },
    });
    expect(await a.holds()).toBe(true);
    // B arrives while A is serving: it does not get the store.
    const refused = await StoreLease.acquire(open(), {
      ttlMs: 60_000,
      waitMs: 0,
      now,
      sleep,
    }).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(StoreBusyError);
    expect((refused as StoreBusyError).holder).toBe(a.holder);
    expect((refused as Error).message).toBe(
      "Another server is serving this store. Try again in a moment.",
    );
    // A renews while B waits: A is alive, and B stops waiting at once rather than for a whole lease.
    let polls = 0;
    const whileAlive = await StoreLease.acquire(open(), {
      ttlMs: 60_000,
      now,
      sleep: async (ms) => {
        polls += 1;
        clock += ms;
        clock += 45_000;
        await a.holds();
      },
    }).catch((err: unknown) => err);
    expect(whileAlive).toBeInstanceOf(StoreBusyError);
    expect(polls).toBe(1);
    // A is frozen past its lease and renews nothing: B takes the store.
    clock += 61_000;
    const b = await StoreLease.acquire(open(), { ttlMs: 60_000, waitMs: 0, now, sleep });
    expect(await b.holds()).toBe(true);
    // A wakes up: the lease names B now, so A is told to stop and serves nothing more.
    expect(await a.holds()).toBe(false);
    expect(lostA).toBe(1);
    expect(await a.holds()).toBe(false);
    // B gives the store back as it closes: the next process need not wait.
    await b.release();
    expect(await b.holds()).toBe(false);
    const c = await StoreLease.acquire(open(), { ttlMs: 60_000, waitMs: 0, now, sleep });
    expect(await c.holds()).toBe(true);
    // Even after B let go, A's hold is gone for good: someone else held the store since.
    expect(await a.holds()).toBe(false);
    expect(lostA).toBe(1);
    await c.release();
    await a.release();
  });

  it("hands the store to a newer build that asks, and never to another instance of its own", async () => {
    const open = await database();
    let yielded = 0;
    const old = await StoreLease.acquire(open(), {
      ttlMs: 900,
      generation: "dpl_old",
      onYield: () => {
        yielded += 1;
        // What a server does here: close its clients and its store, which gives the lease back.
        void old.release();
      },
    });
    // The old build is alive and renewing; the new one asks, and is serving within a renewal or two.
    let newYielded = 0;
    const next = await StoreLease.acquire(open(), {
      ttlMs: 900,
      generation: "dpl_new",
      onYield: () => {
        newYielded += 1;
      },
    });
    expect(yielded).toBe(1);
    expect(await next.holds()).toBe(true);
    expect(await old.holds()).toBe(false);
    // A second instance of the new build is refused as before, and the holder keeps the store.
    const twin = await StoreLease.acquire(open(), {
      ttlMs: 900,
      waitMs: 1500,
      generation: "dpl_new",
    }).catch((err: unknown) => err);
    expect(twin).toBeInstanceOf(StoreBusyError);
    await pause(700);
    expect(newYielded).toBe(0);
    expect(await next.holds()).toBe(true);
    // A process that names no build (henosis serve) asks nobody and is refused too.
    const plain = await StoreLease.acquire(open(), { ttlMs: 900, waitMs: 700 }).catch(
      (err: unknown) => err,
    );
    expect(plain).toBeInstanceOf(StoreBusyError);
    expect(newYielded).toBe(0);
    await next.release();
  });

  it("a server that lost the store answers 'try again' and lets its sockets go", async () => {
    const open = await database();
    const root = mkdtempSync(join(tmpdir(), "henosis-lease-"));
    let clock = 1_000_000;
    const now = () => clock;
    let lost = 0;
    const lease = await StoreLease.acquire(open(), {
      ttlMs: 60_000,
      now,
      onLost: () => {
        lost += 1;
      },
    });
    const store = await MirrorStore.open(open(), { lease });
    const server = new HenosisServer({
      root,
      store,
      model: new ScriptedModel(),
      tools: defaultTools(),
    });
    try {
      const base = `http://127.0.0.1:${await server.listen(0)}`;
      expect((await fetch(`${base}/api/me?user=ana`)).status).toBe(200);
      const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
      // Frozen past its lease; another instance takes the store meanwhile.
      clock += 61_000;
      const other = await StoreLease.acquire(open(), { ttlMs: 60_000, waitMs: 0, now });
      const res = await fetch(`${base}/api/me?user=ana`);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("2");
      expect(((await res.json()) as { error: string }).error).toBe(
        "Another server is serving this store. Try again in a moment.",
      );
      expect(lost).toBe(1);
      ws.send(
        JSON.stringify({
          type: "join",
          sessionId: "s1",
          branch: "main",
          actor: { id: "ana", kind: "human", name: "Ana" },
        }),
      );
      expect(await closed).toBe(1013);
      expect(server.project("default").hosts.has("s1")).toBe(false);
      await other.release();
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("opens a database under the lease, and gives it back on close", async () => {
    const open = await database();
    const first = await mirrorWithLease(open());
    expect(await first.holds()).toBe(true);
    await expect(mirrorWithLease(open(), { leaseWaitMs: 0 })).rejects.toBeInstanceOf(
      StoreBusyError,
    );
    first.writeDoc("notes", { v: 1 });
    await first.close();
    const second = await mirrorWithLease(open(), { leaseWaitMs: 0 });
    expect(second.readDoc("notes")).toEqual({ v: 1 });
    await second.close();
  });
});

describe("two writers on one store", () => {
  it("an append never replaces another writer's event, in a database or a folder", async () => {
    const open = await database();
    const refusedB: StoreConflictError[] = [];
    const a = await MirrorStore.open(open());
    const b = await MirrorStore.open(open(), { onConflict: (e) => refusedB.push(e) });
    a.createLog("chat", "acme", {
      version: 1,
      branches: [{ name: "main", parent: null, forkPoint: null, createdSeq: 0 }],
      events: { main: [event(0, "e0", "made")] },
    });
    await a.flush();
    expect(await b.adoptLog("chat", "acme")).toBe(true);
    // Both hold seq 0 and both say something next: the same seq, two different events.
    a.appendEvents("chat", "acme", [event(1, "from-a", "Ana: ship on Friday")]);
    b.appendEvents("chat", "acme", [event(1, "from-b", "Mo: no, Monday")]);
    await a.flush();
    await b.flush();
    const stored = JSON.stringify(await open().readLog("chat", "acme"));
    expect(stored).toContain("ship on Friday");
    expect(stored).not.toContain("no, Monday");
    expect(refusedB).toHaveLength(1);
    expect(refusedB[0]?.message).toMatch(/another writer already stored event 1/);
    // The same event sent again is not a conflict (a second flush of the same tail).
    a.appendEvents("chat", "acme", [event(1, "from-a", "Ana: ship on Friday")]);
    await a.flush();
    // A log that exists is not created over.
    const pg = open();
    await expect(
      pg.createLog("chat", "acme", { version: 1, branches: [], events: {} }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(JSON.stringify(await pg.readLog("chat", "acme"))).toContain("ship on Friday");
    await a.close();
    await b.close();

    // The same in a folder two mirrors share.
    const root = mkdtempSync(join(tmpdir(), "henosis-folder-"));
    try {
      const durable = new FileStore(root);
      const one = await MirrorStore.open(durable);
      const two = await MirrorStore.open(durable);
      const log = (text: string, id: string) => ({
        version: 1 as const,
        branches: [{ name: "main", parent: null, forkPoint: null, createdSeq: 0 }],
        events: { main: [event(0, id, text)] },
      });
      new LogWriter(one, "session", "billing", null).flush(
        log("acme's notes: margin 41 percent", "x"),
      );
      await one.flush();
      new LogWriter(two, "session", "billing", null).flush(log("beta was here", "y"));
      await two.flush();
      const kept = readFileSync(join(root, "sessions", "billing", "log.json"), "utf8");
      expect(kept).toContain("41 percent");
      expect(kept).not.toContain("beta was here");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("two instances of a server of workspaces over one store", () => {
  class Keyed implements Model {
    constructor(
      readonly name: string,
      readonly apiKey: string,
    ) {}
    async complete() {
      return { text: "DONE", toolCalls: [], done: true };
    }
  }

  async function pair(checkKey: (key: string) => Promise<KeyCheck> = async () => ({ ok: true })) {
    const root = mkdtempSync(join(tmpdir(), "henosis-pair-"));
    const durable = new FileStore(root);
    const make = async () => {
      const store = await MirrorStore.open(durable);
      const server = new HenosisServer({
        root,
        store,
        model: new ScriptedModel(),
        tools: defaultTools(),
        tenancy: "workspaces",
        keysSecret: "a-test-secret-of-enough-length",
        envKey: false,
        offline: () => false,
        checkKey,
        buildKeyed: (key, id) => new Keyed(id, key),
      });
      return { store, server, base: `http://127.0.0.1:${await server.listen(0)}` };
    };
    const a = await make();
    const b = await make();
    const call = async (
      base: string,
      method: string,
      path: string,
      user: string,
      body?: unknown,
    ) => {
      const sep = path.includes("?") ? "&" : "?";
      const res = await fetch(`${base}${path}${sep}user=${user}`, {
        method,
        ...(body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
      const text = await res.text();
      return { status: res.status, text, body: (text ? JSON.parse(text) : null) as never };
    };
    const close = async () => {
      await a.server.close();
      await b.server.close();
      rmSync(root, { recursive: true, force: true });
    };
    return { root, a, b, call, close };
  }

  const joinAs = async (base: string, user: string, projectId: string, sessionId: string) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const msgs: { type: string; message?: string }[] = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString())));
    ws.send(
      JSON.stringify({
        type: "join",
        sessionId,
        projectId,
        branch: "main",
        actor: { id: user, kind: "human", name: user },
      }),
    );
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !msgs.some((m) => m.type === "snapshot" || m.type === "error"))
      await pause(15);
    return { ws, msgs, send: (m: unknown) => ws.send(JSON.stringify(m)) };
  };

  it("does not let one workspace take a session id another holds, through the other instance", async () => {
    const { root, a, b, call, close } = await pair();
    try {
      expect((await call(a.base, "POST", "/api/workspaces", "ana", { name: "Acme" })).status).toBe(
        201,
      );
      expect((await call(b.base, "POST", "/api/workspaces", "bo", { name: "Beta" })).status).toBe(
        201,
      );
      const sa = await joinAs(a.base, "ana", "acme-main", "billing");
      sa.send({ type: "note", text: "acme's billing notes: margin 41 percent" });
      await pause(80);
      await a.store.flush();
      // B never saw acme make "billing"; it asks the store itself before the id is taken.
      const sb = await joinAs(b.base, "bo", "beta-main", "billing");
      expect(sb.msgs.find((m) => m.type === "error")?.message).toBe(
        "That session id is taken. Pick another.",
      );
      expect(sb.msgs.some((m) => m.type === "snapshot")).toBe(false);
      sb.send({ type: "note", text: "beta was here" });
      await pause(80);
      await b.store.flush();
      const stored = readFileSync(join(root, "sessions", "billing", "log.json"), "utf8");
      expect(stored).toContain("41 percent");
      expect(stored).not.toContain("beta was here");
      expect(b.server.project("beta-main").hosts.has("billing")).toBe(false);
      sa.ws.close();
      sb.ws.close();
    } finally {
      await close();
    }
  });

  it("connects one workspace's key without undoing another's that arrived while the provider was asked", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const { a, b, call, close } = await pair(async (key) => {
      if (key === ACME_KEY) await held;
      return { ok: true };
    });
    try {
      await call(a.base, "POST", "/api/workspaces", "ana", { name: "Acme" });
      await call(b.base, "POST", "/api/workspaces", "bo", { name: "Beta" });
      // Ana's key is being checked with the provider on A...
      const anaPut = call(a.base, "PUT", "/api/workspaces/acme/model", "ana", { key: ACME_KEY });
      await pause(60);
      // ...while Bo connects Beta's on B.
      expect(
        (await call(b.base, "PUT", "/api/workspaces/beta/model", "bo", { key: BETA_KEY })).status,
      ).toBe(200);
      await b.store.flush();
      release();
      expect((await anaPut).status).toBe(200);
      await a.store.flush();
      await pause(2200);
      const beta = (await call(b.base, "GET", "/api/workspaces", "bo")).body as {
        workspaces: { model: { connected: boolean; last4: string } }[];
      };
      expect(beta.workspaces[0]?.model).toMatchObject({ connected: true, last4: "beta" });
      const acme = (await call(b.base, "GET", "/api/workspaces", "ana")).body as {
        workspaces: { model: { connected: boolean; last4: string } }[];
      };
      expect(acme.workspaces[0]?.model).toMatchObject({ connected: true, last4: "acme" });
    } finally {
      await close();
    }
  }, 15_000);

  it("keeps a removal made on one instance when a slow request finishes on the other", async () => {
    const { a, b, call, close } = await pair();
    try {
      await call(a.base, "POST", "/api/workspaces", "ana", { name: "Acme" });
      const inv = (await call(a.base, "POST", "/api/workspaces/acme/invites", "ana", {})).body as {
        token: string;
      };
      expect(
        (await call(a.base, "POST", `/api/invites/${inv.token}/accept`, "mo", {})).status,
      ).toBe(200);
      // Cy's request to A arrives, and its body takes its time.
      const { request } = await import("node:http");
      const port = Number(new URL(a.base).port);
      const slow = new Promise<number>((resolve, reject) => {
        const req = request(
          { host: "127.0.0.1", port, path: "/api/workspaces?user=cy", method: "POST" },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.setHeader("content-type", "application/json");
        req.write('{"name":');
        setTimeout(() => req.end('"Gamma"}'), 400);
      });
      await pause(100);
      // Meanwhile, on B, Ana takes Mo out.
      expect((await call(b.base, "DELETE", "/api/workspaces/acme/members/mo", "ana")).status).toBe(
        200,
      );
      expect((await call(b.base, "GET", "/api/chat/acme", "mo")).status).toBe(404);
      await b.store.flush();
      expect(await slow).toBe(201);
      await a.store.flush();
      await pause(2200);
      // Cy's workspace was made, and Mo is still out, on both instances.
      expect((await call(b.base, "GET", "/api/chat/acme", "mo")).status).toBe(404);
      expect((await call(a.base, "GET", "/api/chat/acme", "mo")).status).toBe(404);
      expect((await call(b.base, "GET", "/api/chat/gamma", "cy")).status).toBe(200);
    } finally {
      await close();
    }
  }, 15_000);
});
