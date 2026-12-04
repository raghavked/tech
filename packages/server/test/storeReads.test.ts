/**
 * The folder store keeps in memory the logs it writes, not every log it was asked to read:
 * a page of the audit trail reads the logs of thousands of sessions once each.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChainEvent } from "@henosis/kernel";
import { DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectHost } from "../src/projectHost.js";
import { type AnyLog, eventsOf, FileStore } from "../src/store/index.js";

const event = (seq: number): ChainEvent =>
  ({
    id: `e${seq}`,
    prev: seq > 0 ? `e${seq - 1}` : null,
    seq,
    branch: "main",
    kind: "note.added",
    actor: "ana",
    payload: { text: `note ${seq}` },
  }) as unknown as ChainEvent;

const logOf = (n: number): AnyLog => ({
  version: 1,
  branches: [{ name: "main", parent: null, forkPoint: null, createdSeq: 0 }],
  events: { main: Array.from({ length: n }, (_, i) => event(i)) },
});

describe("what the folder store keeps of the logs it reads", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const fresh = () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-reads-"));
    roots.push(root);
    return root;
  };

  it("lets go of logs that are only read, but for the few read last", () => {
    const root = fresh();
    const seed = new FileStore(root);
    for (let i = 0; i < 200; i++) seed.writeLog("session", `s${i}`, logOf(3));
    const store = new FileStore(root);
    for (let i = 0; i < 200; i++)
      expect(eventsOf(store.readLog("session", `s${i}`) as AnyLog)).toHaveLength(3);
    const held = store.logsHeld();
    expect(held.written).toBe(0);
    expect(held.read).toBeLessThanOrEqual(16);
    // Read again, every one is still answered.
    expect(eventsOf(store.readLog("session", "s0") as AnyLog)).toHaveLength(3);
  });

  it("appends to a log it read a moment ago without reading the file again, and to one it did not", () => {
    const root = fresh();
    const seed = new FileStore(root);
    seed.writeLog("session", "opened", logOf(3));
    seed.writeLog("session", "cold", logOf(2));
    const store = new FileStore(root);
    expect(eventsOf(store.readLog("session", "opened") as AnyLog)).toHaveLength(3);
    // The file changes under the store (nobody does this; it shows which copy is appended to).
    writeFileSync(store.logPath("session", "opened"), JSON.stringify(logOf(1)));
    store.appendEvents("session", "opened", [event(3)]);
    expect(eventsOf(new FileStore(root).readLog("session", "opened") as AnyLog)).toHaveLength(4);
    expect(store.logsHeld()).toEqual({ written: 1, read: 0 });
    // A log that was never read here is read from the file for its first append.
    store.appendEvents("session", "cold", [event(2)]);
    expect(eventsOf(new FileStore(root).readLog("session", "cold") as AnyLog)).toHaveLength(3);
    // One read long ago (many reads since) is read from the file again, and nothing is lost.
    seed.writeLog("session", "old", logOf(5));
    store.readLog("session", "old");
    for (let i = 0; i < 40; i++) {
      seed.writeLog("session", `x${i}`, logOf(1));
      store.readLog("session", `x${i}`);
    }
    store.appendEvents("session", "old", [event(5)]);
    expect(eventsOf(new FileStore(root).readLog("session", "old") as AnyLog)).toHaveLength(6);
    // A log this store writes stays the copy it appends to, also after it is read again.
    store.readLog("session", "old");
    store.appendEvents("session", "old", [event(6)]);
    expect(eventsOf(store.readLog("session", "old") as AnyLog)).toHaveLength(7);
    expect(store.logsHeld().written).toBe(3);
    store.deleteLog("session", "old");
    expect(store.readLog("session", "old")).toBeNull();
  });

  it("drops the copy of a log its host let go of, and appends to it again from the file", () => {
    const root = fresh();
    const store = new FileStore(root);
    for (let i = 0; i < 50; i++) store.writeLog("session", `s${i}`, logOf(3));
    expect(store.logsHeld().written).toBe(50);
    for (let i = 0; i < 50; i++) store.releaseLog("session", `s${i}`);
    expect(store.logsHeld()).toEqual({ written: 0, read: 0 });
    // Letting go of one the store does not hold does nothing.
    store.releaseLog("session", "never");
    // Every one is still in the folder, and an append finds what was written before.
    expect(eventsOf(store.readLog("session", "s7") as AnyLog)).toHaveLength(3);
    store.appendEvents("session", "s7", [event(3)]);
    expect(eventsOf(new FileStore(root).readLog("session", "s7") as AnyLog)).toHaveLength(4);
    expect(store.logsHeld().written).toBe(1);
  });

  it("a project lets go of a session's log when it closes the session's host as idle", async () => {
    const root = fresh();
    const store = new FileStore(root);
    let clock = 1_000_000;
    const host = new ProjectHost({
      root,
      store,
      projectId: "billing",
      orgId: "nw",
      teamId: "pay",
      name: "Billing",
      model: new ScriptedModel(),
      tools: defaultTools(),
      // Nothing asks for approval: a session runs to its end and comes to rest.
      sessionPolicy: {
        ...DEFAULT_SESSION_POLICY,
        approvals: {
          read: "none",
          write: "none",
          exec: "none",
          external: "none",
          irreversible: "none",
        },
        maxTurns: 20,
      },
      now: () => clock,
      sessionIdleMs: 60_000,
    });
    const ids = ["s1", "s2", "s3"];
    for (const id of ids) {
      const sh = host.session(id, { title: `Work ${id}`, ownerId: "ana" });
      sh.session.join("main", { id: "ana", kind: "human", name: "Ana" }, "owner");
      sh.session.directive("main", "ana", { text: "Build a doubling helper" });
      await sh.drive();
      sh.flush();
    }
    const sessionLogs = () => host.hosts.size;
    expect(sessionLogs()).toBe(3);
    // The three session logs and the project's ledger are held while their hosts are open.
    expect(store.logsHeld().written).toBe(4);

    clock += 61_000;
    expect(host.sweep().closed.sort()).toEqual(ids);
    // Only the ledger of the open project is left.
    expect(store.logsHeld().written).toBe(1);

    // The folder holds each log whole, as its host left it.
    const before = eventsOf(new FileStore(root).readLog("session", "s2") as AnyLog);
    expect(before.length).toBeGreaterThan(10);

    // Someone comes back to one: the same log, and what it then writes is appended to it.
    const back = host.session("s2");
    expect(
      back.session
        .events("main")
        .slice(0, before.length)
        .map((e) => e.id),
    ).toEqual(before.map((e) => e.id));
    back.session.directive("main", "ana", { text: "And a tripling helper" });
    await back.drive();
    back.flush();
    const after = eventsOf(new FileStore(root).readLog("session", "s2") as AnyLog);
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.slice(0, before.length).map((e) => e.id)).toEqual(before.map((e) => e.id));
    expect(store.logsHeld().written).toBe(2);
    host.close();
    expect(store.logsHeld().written).toBe(1);
  });
});
