/**
 * On a database, what people made outlives the machine (docs/20_hosting.md, "What is kept
 * where"). A server runs a session, keeps a search and fills an inbox; a second server opens
 * the same database from an empty folder, as a replaced function instance does, and has the
 * file contents, the inbox, the kept search and today's token totals. A folder store keeps
 * working as it did.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blobHash, fold, type SessionState } from "@henosis/kernel";
import type { Actor, ClientMessage, ServerMessage } from "@henosis/protocol";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { newDb } from "pg-mem";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { UsageDays } from "../src/glance.js";
import { inboxDocOf, Notifier } from "../src/notify.js";
import { SavedSearches } from "../src/search.js";
import { HenosisServer } from "../src/server.js";
import { sessionDir } from "../src/storage.js";
import {
  FileStore,
  MAX_BLOB_BYTES,
  MirrorStore,
  type PgPool,
  PostgresStore,
} from "../src/store/index.js";

const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bo: Actor = { id: "bo", kind: "human", name: "Bo" };

function memPool(db: ReturnType<typeof newDb>): PgPool {
  const { Pool } = db.adapters.createPg();
  return new Pool() as unknown as PgPool;
}

class Client {
  ws: WebSocket;
  state: SessionState | null = null;
  private waiters: (() => void)[] = [];
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString()) as ServerMessage;
      if (m.type === "snapshot") this.state = fold(m.events);
      if (m.type === "event" && this.state) this.state = fold([m.event], this.state);
      if (m.type === "event" && m.event.kind === "approval.requested")
        this.send({ type: "vote", approvalId: m.event.payload.approvalId, vote: "approve" });
      for (const w of this.waiters.splice(0)) w();
    });
  }
  open(): Promise<void> {
    return new Promise((r) => this.ws.once("open", () => r()));
  }
  send(m: ClientMessage): void {
    this.ws.send(JSON.stringify(m));
  }
  async until(pred: (s: SessionState) => boolean, ms = 15000): Promise<SessionState> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.state && pred(this.state)) return this.state;
      await Promise.race([
        new Promise<void>((r) => this.waiters.push(r)),
        new Promise((r) => setTimeout(r, 100)),
      ]);
    }
    throw new Error("timeout waiting for state");
  }
}

const dirs: string[] = [];
const tmp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `henosis-${name}-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A server on the database; the first one on it makes the tables (pg-mem makes them once). */
async function serverOn(db: ReturnType<typeof newDb>, root: string, first = false) {
  const pg = new PostgresStore(memPool(db));
  if (first) await pg.ensureSchema();
  const server = new HenosisServer({
    root,
    store: await MirrorStore.open(pg),
    model: new ScriptedModel(),
    tools: defaultTools(),
  });
  const port = await server.listen(0);
  return { server, port, url: `http://127.0.0.1:${port}` };
}

describe("a database keeps what the machine used to", () => {
  it("file contents, the inbox, kept searches and today's tokens are there on a machine with an empty folder", async () => {
    const db = newDb();
    const first = await serverOn(db, tmp("first"), true);
    const a = new Client(`ws://127.0.0.1:${first.port}/ws`);
    const b = new Client(`ws://127.0.0.1:${first.port}/ws`);
    await Promise.all([a.open(), b.open()]);
    a.send({ type: "join", sessionId: "s1", actor: ana, branch: "main" });
    await a.until((s) => s.participants.ana?.role === "owner");
    b.send({ type: "join", sessionId: "s1", actor: bo, branch: "main" });
    await b.until((s) => Boolean(s.participants.bo));
    a.send({
      type: "directive",
      input: {
        text: "Build a greeter",
        mode: "steer",
        scope: "goal",
        supersedes: [],
        interrupt: false,
      },
    });
    const done = await a.until(
      (s) => s.turns.length > 0 && s.turns[s.turns.length - 1]?.summary.startsWith("DONE") === true,
    );
    const path = "src/build_a_greeter.mjs";
    const hash = done.workspace[path] as string;
    const content = first.server.host("s1").session.readFile("main", path);
    expect(content).toBeTruthy();

    const kept = await fetch(`${first.url}/api/search/saved?user=ana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: "greeter", name: "Greeter work" }),
    });
    expect(kept.status).toBe(200);
    const inboxOf = async (url: string, who: string) =>
      (
        (await (await fetch(`${url}/api/notifications?user=${who}`)).json()) as {
          notifications: { id: string; title: string; read: boolean }[];
        }
      ).notifications;
    const before = { ana: await inboxOf(first.url, "ana"), bo: await inboxOf(first.url, "bo") };
    expect(before.ana.length + before.bo.length).toBeGreaterThan(0);
    const tokens = first.server.usageDays.of("ana");
    expect(tokens.output).toBeGreaterThan(0);
    a.ws.close();
    b.ws.close();
    await first.server.close();

    // The rows are in the database: the file version by its hash, an inbox per person.
    const check = new PostgresStore(memPool(db));
    const blobs = await check.readBlobs(null, 100);
    expect(blobs.find((x) => x.hash === hash)).toEqual({ scope: "s1", hash, content });
    const docs = await check.listDocs();
    expect(docs).toContain("searches");
    expect(docs).toContain("usage-days");
    for (const who of ["ana", "bo"] as const)
      if (before[who].length) expect(docs).toContain(inboxDocOf(who));

    // A replaced instance: the same database, a folder with nothing in it.
    const emptyRoot = tmp("second");
    const second = await serverOn(db, emptyRoot);
    expect(second.server.host("s1").session.readFile("main", path)).toBe(content);
    const file = (await (
      await fetch(`${second.url}/api/projects/default/sessions/s1/file?branch=main&path=${path}`)
    ).json()) as { content?: string };
    expect(file.content).toBe(content);
    for (const who of ["ana", "bo"] as const)
      expect((await inboxOf(second.url, who)).map((n) => [n.id, n.title, n.read])).toEqual(
        before[who].map((n) => [n.id, n.title, n.read]),
      );
    const searches = (await (await fetch(`${second.url}/api/search/saved?user=ana`)).json()) as {
      searches: { q: string; name: string }[];
    };
    expect(searches.searches.map((s) => [s.q, s.name])).toEqual([["greeter", "Greeter work"]]);
    expect(second.server.usageDays.of("ana")).toEqual(tokens);
    // The folder is a copy again, for whatever reads the disk.
    expect(existsSync(join(sessionDir(emptyRoot, "s1"), "blobs", hash))).toBe(true);
    await second.server.close();
  }, 40_000);

  it("removes a session's file versions with its log, and refuses a version larger than a row may be", async () => {
    const db = newDb();
    const pg = new PostgresStore(memPool(db));
    await pg.ensureSchema();
    const mirror = await MirrorStore.open(pg);
    const one = blobHash("one");
    mirror.putBlob?.("s1", one, "one");
    mirror.putBlob?.("s2", blobHash("two"), "two");
    // The same content twice is one row.
    mirror.putBlob?.("s1", one, "one");
    await mirror.flush();
    expect((await pg.readBlobs(null, 10)).map((x) => x.scope)).toEqual(["s1", "s2"]);
    mirror.deleteLog("session", "s1");
    await mirror.flush();
    expect((await pg.readBlobs(null, 10)).map((x) => x.scope)).toEqual(["s2"]);
    expect(mirror.blobsOf?.("s1").size).toBe(0);

    const huge = "x".repeat(MAX_BLOB_BYTES + 1);
    expect(() => mirror.putBlob?.("s2", blobHash(huge), huge)).toThrow(/at most 8 MB/);
    await expect(pg.putBlob("s2", blobHash(huge), huge)).rejects.toThrow(/at most 8 MB/);
    await mirror.flush();
    expect(await pg.readBlobs(null, 10)).toHaveLength(1);
    // Read in pages, in order: a start that loads them asks for a hundred at a time.
    for (let i = 0; i < 7; i++) await pg.putBlob("s3", blobHash(`v${i}`), `v${i}`);
    const pages: string[] = [];
    let after: { scope: string; hash: string } | null = null;
    for (;;) {
      const page = await pg.readBlobs(after, 3);
      pages.push(...page.map((x) => x.content));
      const last = page.at(-1);
      if (!last || page.length < 3) break;
      after = { scope: last.scope, hash: last.hash };
    }
    expect(pages.sort()).toEqual(["two", "v0", "v1", "v2", "v3", "v4", "v5", "v6"]);
    await mirror.close();
  });

  it("takes in what a server on a database used to keep on its own disk, the first time it opens", async () => {
    const db = newDb();
    const root = tmp("legacy");
    // A server of before: logs in the database, file versions and two documents on its disk.
    const first = await serverOn(db, root, true);
    const host = first.server.host("old", "Old session");
    host.session.join("main", ana, "owner");
    await first.server.close();
    const hash = blobHash("written before");
    mkdirSync(join(sessionDir(root, "old"), "blobs"), { recursive: true });
    writeFileSync(join(sessionDir(root, "old"), "blobs", hash), "written before");
    const wipe = new PostgresStore(memPool(db));
    await wipe.batch([
      { op: "writeDoc", name: "searches", json: { saved: [] } },
      { op: "writeDoc", name: "usage-days", json: { days: {} } },
    ]);
    const legacy = tmp("legacy-docs");
    writeFileSync(
      join(legacy, "searches.json"),
      JSON.stringify({ saved: [{ id: "ss1", userId: "ana", name: "Old", q: "old", at: 1 }] }),
    );
    // A store with no document yet reads the file once; one that has the document does not.
    const fresh = new FileStore(tmp("fresh"));
    expect(new SavedSearches(fresh, legacy).list("ana").map((s) => s.q)).toEqual(["old"]);
    const mirror = await MirrorStore.open(new PostgresStore(memPool(db)));
    expect(new SavedSearches(mirror, legacy).list("ana")).toEqual([]);
    await mirror.close();

    const second = await serverOn(db, root);
    second.server.host("old");
    await second.server.store.flush();
    const check = new PostgresStore(memPool(db));
    expect((await check.readBlobs(null, 10)).map((x) => [x.scope, x.content])).toEqual([
      ["old", "written before"],
    ]);
    await second.server.close();
  });
});

describe("a folder store keeps working as it did", () => {
  it("keeps file versions in the session's folder, and the two documents where they were", async () => {
    const root = tmp("folder");
    const server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
    const host = server.host("s1", "Folder");
    host.session.join("main", ana, "owner");
    host.session.writeFile("main", "ana", "a.txt", "hello");
    server.usageDays.record("ana", { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 });
    server.searches.save("ana", { q: "hello" });
    await server.close();
    expect(readdirSync(join(sessionDir(root, "s1"), "blobs"))).toEqual([blobHash("hello")]);
    expect(existsSync(join(root, "usage-days.json"))).toBe(true);
    expect(existsSync(join(root, "searches.json"))).toBe(true);
    expect(new UsageDays(root).of("ana").output).toBe(7);
    expect(new SavedSearches(root).list("ana").map((s) => s.q)).toEqual(["hello"]);
  });

  it("keeps the inbox across a restart, a document per person, at most two hundred items each", () => {
    const root = tmp("inbox");
    const first = new Notifier(root);
    for (let i = 0; i < 230; i++)
      first.notify("ana@example.com", {
        kind: "mention",
        who: "Bo",
        verb: "mentioned you",
        what: `in thread ${i}`,
        link: `henosis://p/default/s/s${i}`,
      });
    const one = first.notify("bo", {
      kind: "mention",
      who: "Ana",
      verb: "mentioned you",
      what: "once",
      link: "henosis://p/default/s/s1",
    });
    first.markRead("bo", [one.id]);
    first.flush();
    // The person's id is inside the document; its name is a hash, safe as a file name.
    expect(readdirSync(root).sort()).toEqual(
      [`${inboxDocOf("ana@example.com")}.json`, `${inboxDocOf("bo")}.json`].sort(),
    );
    const again = new Notifier(root);
    const mine = again.list("ana@example.com");
    expect(mine).toHaveLength(200);
    expect(mine.at(-1)?.what).toBe("in thread 229");
    expect(again.list("bo").map((n) => [n.id, n.read])).toEqual([[one.id, true]]);
    expect(again.list("nobody")).toEqual([]);
  });
});
