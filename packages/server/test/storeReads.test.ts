/**
 * The folder store keeps in memory the logs it writes, not every log it was asked to read:
 * a page of the audit trail reads the logs of thousands of sessions once each.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChainEvent } from "@henosis/kernel";
import { afterEach, describe, expect, it } from "vitest";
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
});
