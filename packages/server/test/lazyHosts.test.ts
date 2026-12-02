/**
 * Sessions are hosted when they are needed (projectHost.ts): a project opens from its ledger
 * without reading any other project's logs, hosts only its live sessions, hosts one at rest
 * when someone comes to it, and closes a host that has been at rest and untouched for the
 * idle time. Nothing is lost on the way and a client is sent the same events either way.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage, SessionPolicy } from "@henosis/protocol";
import { DEFAULT_APPROVAL_POLICY, DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClientLink } from "../src/host.js";
import { ProjectHost, type ProjectHostOptions, SESSION_IDLE_MS } from "../src/projectHost.js";
import { FileStore, type LiveStore, type LogKind } from "../src/store/index.js";

const sessionPolicy: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: DEFAULT_APPROVAL_POLICY,
  maxTurns: 20,
};
/** Nothing asks for approval: a session runs to its end. */
const free: SessionPolicy = {
  ...sessionPolicy,
  approvals: { read: "none", write: "none", exec: "none", external: "none", irreversible: "none" },
};

/** A file store that counts the session logs read from it. */
function counting(root: string): { store: LiveStore; reads: string[] } {
  const inner = new FileStore(root);
  const reads: string[] = [];
  const store: LiveStore = {
    readLog: (kind: LogKind, id: string) => {
      if (kind === "session") reads.push(id);
      return inner.readLog(kind, id);
    },
    writeLog: (k, id, log) => inner.writeLog(k, id, log),
    appendEvents: (k, id, events, branches) => inner.appendEvents(k, id, events, branches),
    listLogs: (k) => inner.listLogs(k),
    deleteLog: (k, id) => inner.deleteLog(k, id),
    readDoc: (name) => inner.readDoc(name),
    writeDoc: (name, json) => inner.writeDoc(name, json),
    listDocs: () => inner.listDocs(),
    flush: () => inner.flush(),
    close: () => inner.close(),
  };
  return { store, reads };
}

/** Wait until a session has nothing under way. */
async function rest(sh: { busy: boolean; atRest(): boolean; clientCount: number }): Promise<void> {
  for (let i = 0; i < 500; i++) {
    await new Promise((r) => setTimeout(r, 5));
    if (sh.clientCount > 0 ? !sh.busy || i > 20 : sh.atRest()) break;
  }
}

function link(id: string, name: string): ClientLink & { got: ServerMessage[] } {
  const got: ServerMessage[] = [];
  return {
    actor: { id, kind: "human", name },
    branch: "main",
    status: "",
    got,
    send: (m) => got.push(m),
  };
}

describe("session hosts are opened when needed and closed when idle", () => {
  let root: string;
  let clock: number;
  const open = (projectId: string, extra: Partial<ProjectHostOptions> = {}) =>
    new ProjectHost({
      root,
      projectId,
      orgId: "nw",
      teamId: "pay",
      name: projectId,
      model: new ScriptedModel(),
      tools: defaultTools(),
      sessionPolicy: free,
      now: () => clock,
      ...extra,
    });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "henosis-lazy-"));
    clock = 1_000_000;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("a project opens from its ledger: no other project's session log is read, and a finished session is not hosted", async () => {
    const billing = open("billing");
    for (const id of ["b1", "b2", "b3"]) {
      const sh = billing.session(id, { title: "Build a doubling helper", ownerId: "ana" });
      sh.session.join("main", { id: "ana", kind: "human", name: "Ana" }, "owner");
      sh.session.directive("main", "ana", { text: `Build a doubling helper ${id}` });
      await sh.drive();
      expect(sh.session.state().turns.at(-1)?.summary.startsWith("DONE")).toBe(true);
    }
    billing.close();
    const search = open("search");
    for (const id of ["s1", "s2", "s3", "s4", "s5"])
      search.session(id, { title: "Tune ranking", ownerId: "bo" });
    search.close();

    const { store, reads } = counting(root);
    const again = open("billing", { store });
    // It used to read every session log in the store to find its own three.
    expect(reads.filter((id) => id.startsWith("s"))).toEqual([]);
    expect(again.sessionIds().sort()).toEqual(["b1", "b2", "b3"]);
    // All three finished: the ledger says so, and none of them is read or hosted.
    expect(reads).toEqual([]);
    expect(again.hosts.size).toBe(0);
    // Someone comes back to one: it is hosted then, with all it had.
    const b2 = again.session("b2");
    expect(Object.keys(b2.session.state().workspace).length).toBeGreaterThan(0);
    expect([...again.hosts.keys()]).toEqual(["b2"]);
    again.close();
  });

  it("a session that waits on a person is hosted as the project opens, and its turn resumes", async () => {
    const first = open("billing", { sessionPolicy });
    const sh = first.session("w1", { title: "Deploy", ownerId: "ana" });
    sh.session.join("main", { id: "ana", kind: "human", name: "Ana" }, "owner");
    sh.session.directive("main", "ana", { text: "Build a doubling helper and deploy it" });
    void sh.drive();
    for (let i = 0; i < 200 && sh.session.state().status !== "awaiting_approval"; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(sh.session.state().status).toBe("awaiting_approval");
    const rested = first.session("r1", { title: "Notes", ownerId: "ana" });
    expect(rested.atRest()).toBe(true);
    first.close();

    const again = open("billing", { sessionPolicy });
    expect([...again.hosts.keys()]).toEqual(["w1"]);
    const w1 = again.hosts.get("w1");
    expect(w1?.session.state().status).toBe("awaiting_approval");
    // The turn it was holding is resumed without asking again: one approval waits, as before
    // the restart, so the count people are shown does not grow every time the server starts.
    await new Promise((r) => setTimeout(r, 30));
    expect(
      Object.values(w1?.session.state().approvals ?? {}).filter((a) => a.status === "pending"),
    ).toHaveLength(1);
    expect(again.summary().cards.w1?.state.approvals).toEqual(
      Object.fromEntries(
        Object.entries(w1?.session.state().approvals ?? {}).filter(
          ([, a]) => a.status === "pending",
        ),
      ),
    );
    // The vote lands on the reopened host and the turn it was holding goes on.
    const pending = Object.values(w1?.session.state().approvals ?? {}).find(
      (a) => a.status === "pending",
    );
    expect(pending).toBeDefined();
    w1?.session.vote("main", "ana", pending?.id ?? "", "approve", 5);
    for (
      let i = 0;
      i < 200 && w1?.session.state().approvals[pending?.id ?? ""]?.status === "pending";
      i++
    )
      await new Promise((r) => setTimeout(r, 10));
    expect(w1?.session.state().approvals[pending?.id ?? ""]?.status).toBe("granted");
    // Never closed as idle while it waits, however long.
    clock += 100 * SESSION_IDLE_MS;
    expect(again.sweep().closed).not.toContain("w1");
    again.close();
  });

  it("closes a host at rest after the idle time and opens it again on demand: the same events, nothing lost", async () => {
    const host = open("billing", { sessionIdleMs: 60_000 });
    const sh = host.session("s1", { title: "Build a doubling helper", ownerId: "ana" });
    const ana = link("ana", "Ana");
    sh.join(ana);
    sh.handle(ana, { type: "directive", input: { text: "Build a doubling helper" } } as never);
    for (let i = 0; i < 500 && !sh.session.state().turns.at(-1)?.summary.startsWith("DONE"); i++)
      await new Promise((r) => setTimeout(r, 5));
    const before = sh.session.events("main").map((e) => e.id);
    expect(before.length).toBeGreaterThan(10);

    // Attached: never closed, however long nothing happens.
    clock += 10 * 60_000;
    expect(host.sweep().closed).toEqual([]);
    sh.leave(ana);
    const left = sh.session.events("main").map((e) => e.id);
    // Not yet idle for the stated time.
    clock += 30_000;
    expect(host.sweep().closed).toEqual([]);
    clock += 31_000;
    expect(host.sweep().closed).toEqual(["s1"]);
    expect(host.hosts.size).toBe(0);
    expect(sh.closed).toBe(true);
    // The project still knows it, and a list still shows it.
    expect(host.sessionIds()).toEqual(["s1"]);
    expect(host.summary().open).toBe(1);

    // Someone comes back: a new host, the same log, and the snapshot a client always got.
    const back = host.session("s1");
    expect(back).not.toBe(sh);
    const again = link("ana", "Ana");
    back.join(again);
    const snapshot = again.got.find((m) => m.type === "snapshot");
    const events = snapshot?.type === "snapshot" ? snapshot.events.map((e) => e.id) : [];
    expect(events.slice(0, left.length)).toEqual(left);
    // The only new event is the person joining again.
    expect(events.length).toBe(left.length + 1);
    // It works on: a new word starts a new turn in the reopened host.
    const turns = back.session.state().turns.length;
    back.handle(again, { type: "directive", input: { text: "Add a tripling helper" } } as never);
    for (let i = 0; i < 500 && back.session.state().turns.length <= turns; i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(back.session.state().turns.length).toBeGreaterThan(turns);
    await rest(back);
    back.leave(again);
    host.close();

    // And what the store holds is the whole of it.
    const reopened = open("billing");
    const ids = reopened
      .session("s1")
      .session.events("main")
      .map((e) => e.id);
    expect(ids.slice(0, before.length)).toEqual(before);
    expect(ids.length).toBe(back.session.events("main").length);
    reopened.close();
  });

  it("a host closed as idle that is written through again is taken back, so its events are not lost", () => {
    const host = open("billing", { sessionIdleMs: 60_000 });
    const sh = host.session("s1", { title: "Notes", ownerId: "ana" });
    sh.session.join("main", { id: "ana", kind: "human", name: "Ana" }, "owner");
    sh.session.leave("main", "ana");
    clock += 61_000;
    expect(host.sweep().closed).toEqual(["s1"]);
    // Someone kept the old host across its closing and writes through it.
    sh.session.join("main", { id: "ana", kind: "human", name: "Ana" }, "owner");
    sh.session.note("main", "ana", "kept across the close");
    expect(host.hosts.peek("s1")).toBe(sh);
    expect(sh.closed).toBe(false);
    host.close();
    const reopened = open("billing");
    const notes = reopened
      .session("s1")
      .session.state()
      .notes.map((n) => n.text);
    expect(notes).toEqual(["kept across the close"]);
    reopened.close();
  });
});
