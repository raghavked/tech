/**
 * The memory fold is linear and deterministic: a ledger folded in one pass, one event at a
 * time or in two halves gives the same state; a state handed out earlier is not changed by a
 * later event; an event copies only what it touches; and the ledger is never written to.
 */
import { describe, expect, it } from "vitest";
import type { MemoryEvent } from "../src/events.js";
import { foldMemory, initialMemoryState, type MemoryState, reduceMemory } from "../src/state.js";
import { MemoryStore } from "../src/store.js";

const project = { orgId: "northwind", teamId: "payments", projectId: "billing" };
const ana = { userId: "ana", userName: "Ana", sessionId: "s-ana", agentId: "agent" };
const bo = { userId: "bo", userName: "Bo", sessionId: "s-bo", agentId: "agent" };

/** A ledger that uses every kind of memory event at least once. */
function variedLedger(): MemoryEvent[] {
  const m = MemoryStore.create("northwind");
  const a1 = m.remember({
    scope: project,
    key: "db.engine",
    content: "Postgres 16",
    attribution: ana,
  });
  m.remember({
    scope: project,
    key: "db.engine",
    content: "Postgres 16 with pgbouncer",
    attribution: ana,
  });
  const b1 = m.remember({ scope: project, key: "db.engine", content: "MySQL 8", attribution: bo });
  if (b1.conflictId) m.resolveConflict("dee", b1.conflictId, b1.entry.id, "Bo checked the cluster");
  const c1 = m.remember({
    scope: project,
    key: "ci",
    content: "CI runs on push",
    attribution: ana,
  });
  m.remember({ scope: project, key: "lint", content: "Biome, not eslint", attribution: bo });
  m.contextFor(project, "s-ana");
  m.contextFor(project, "s-bo");
  m.retract(ana, c1.entry.id, "CI moved to merge queue");
  m.remember({ scope: project, key: "secret", content: "token abc", attribution: bo });
  const secret = Object.values(m.state().entries).find((e) => e.key === "secret");
  if (secret) m.redact("dee", secret.id);
  m.compact(project, 0);
  m.contextFor(project, "api");
  expect(a1.entry.id).toBeTruthy();
  return m.ledger.eventsOf("main");
}

describe("the memory fold", () => {
  it("gives the same state in one pass, one event at a time and in two halves", () => {
    const events = variedLedger();
    expect(new Set(events.map((e) => e.kind))).toEqual(
      new Set([
        "memory.created",
        "memory.appended",
        "memory.conflict.opened",
        "memory.conflict.resolved",
        "memory.compacted",
        "memory.redacted",
        "memory.read",
      ]),
    );
    const once = foldMemory(events);
    let stepped = initialMemoryState();
    for (const e of events) stepped = reduceMemory(stepped, e);
    const mid = Math.floor(events.length / 2);
    const halves = foldMemory(events.slice(mid), foldMemory(events.slice(0, mid)));
    let byChunk = initialMemoryState();
    for (let at = 0; at < events.length; at += 3)
      byChunk = foldMemory(events.slice(at, at + 3), byChunk);
    for (const s of [stepped, halves, byChunk]) {
      expect(s).toEqual(once);
      expect(JSON.stringify(s)).toBe(JSON.stringify(once));
    }
  });

  it("leaves a state handed out earlier as it was, and never writes to the ledger", () => {
    const events = variedLedger();
    const ledger = JSON.stringify(events);
    const kept: { state: MemoryState; was: string }[] = [];
    let s = initialMemoryState();
    for (const e of events) {
      s = reduceMemory(s, e);
      kept.push({ state: s, was: JSON.stringify(s) });
    }
    for (const k of kept) expect(JSON.stringify(k.state)).toBe(k.was);
    const mid = Math.floor(events.length / 2);
    const from = foldMemory(events.slice(0, mid));
    const was = JSON.stringify(from);
    foldMemory(events.slice(mid), from);
    expect(JSON.stringify(from)).toBe(was);
    expect(JSON.stringify(events)).toBe(ledger);
  });

  it("an event copies what it touches and shares the rest", () => {
    const m = MemoryStore.create("northwind");
    const a = m.remember({ scope: project, key: "a", content: "first", attribution: ana });
    const before = m.state();
    m.remember({ scope: project, key: "b", content: "second", attribution: bo });
    const after = m.state();
    expect(after).not.toBe(before);
    expect(Object.keys(before.entries)).toEqual([a.entry.id]);
    expect(after.entries[a.entry.id]).toBe(before.entries[a.entry.id]);
    expect(after.conflicts).toBe(before.conflicts);
    expect(after.compactions).toBe(before.compactions);
  });

  it("folds a long ledger in time that grows with the ledger, not with its square", () => {
    // Entries go straight into the ledger: `remember` looks for an earlier entry of the same
    // key each time, which is the store's work, not the fold's.
    const m = MemoryStore.create("northwind");
    const first = m.remember({ scope: project, key: "seed", content: "seed", attribution: ana });
    const N = 6000;
    for (let i = 0; i < N; i++)
      m.ledger.append("main", "ana", {
        kind: "memory.appended",
        payload: {
          entry: {
            ...first.entry,
            id: `mem_${i.toString(16).padStart(12, "0")}`,
            scope: { ...project, projectId: `p-${i % 50}` },
            key: `module.task_${i}`,
            content: `task_${i} lives in src/task_${i}.mjs`,
          },
        },
      });
    const events = m.ledger.eventsOf("main");
    const t0 = performance.now();
    const state = foldMemory(events);
    const ms = performance.now() - t0;
    expect(Object.keys(state.entries)).toHaveLength(N + 1);
    // Copying the whole state per event took over a minute at this size; this takes tens
    // of milliseconds, and the bound leaves room for a busy machine.
    expect(ms).toBeLessThan(3000);
  }, 60_000);
});
