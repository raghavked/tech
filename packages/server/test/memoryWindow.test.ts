/**
 * The memory feed by window (memoryQuery.ts): `?limit` carries the latest entries that match
 * and a cursor to the older ones, instead of every entry the workspace ever kept.
 */
import { MemoryStore } from "@henosis/memory";
import { describe, expect, it } from "vitest";
import { memoryFeed, memoryQueryOf } from "../src/memoryQuery.js";

const scope = { orgId: "northwind", teamId: "payments", projectId: "billing" };
const ana = { userId: "ana", userName: "Ana", sessionId: "s-ana", agentId: "agent" };

function seeded(n: number): MemoryStore {
  const m = MemoryStore.create("northwind");
  for (let i = 0; i < n; i++)
    m.remember({
      scope,
      kind: "fact",
      key: `fact.${i}`,
      content: `Fact number ${i} about the billing service`,
      tags: [],
      evidence: [],
      attribution: ana,
    });
  return m;
}

describe("the memory feed by window", () => {
  it("carries the latest entries, a cursor to the older ones, and stats over everything", () => {
    const st = seeded(120).state();
    const whole = memoryFeed(st);
    expect(whole.entries.length).toBe(120);
    expect(whole.total).toBeUndefined();
    const first = memoryFeed(st, memoryQueryOf(new URLSearchParams("limit=50")));
    expect(first.entries.length).toBe(50);
    expect(first.entries.at(-1)?.key).toBe("fact.119");
    expect(first.entries[0]?.key).toBe("fact.70");
    expect(first.total).toBe(120);
    expect(first.stats.entries).toBe(120);
    expect(first.prev).toBe(first.entries[0]?.seq);
    // The window is a fraction of the whole feed.
    expect(JSON.stringify(first).length * 2).toBeLessThan(JSON.stringify(whole).length);
    const second = memoryFeed(
      st,
      memoryQueryOf(new URLSearchParams(`limit=50&before=${first.prev}`)),
    );
    expect(second.entries.map((e) => e.key).at(-1)).toBe("fact.69");
    const third = memoryFeed(
      st,
      memoryQueryOf(new URLSearchParams(`limit=50&before=${second.prev}`)),
    );
    expect(third.entries.length).toBe(20);
    expect(third.prev).toBeNull();
    // The three pages are the whole feed, each entry once.
    const paged = [...third.entries, ...second.entries, ...first.entries].map((e) => e.id);
    expect(paged).toEqual([...whole.entries].sort((a, b) => a.seq - b.seq).map((e) => e.id));
  });

  it("keeps the other filters, and a limit past the cap is the cap", () => {
    const st = seeded(30).state();
    const q = memoryQueryOf(new URLSearchParams("limit=100000&q=number 2"));
    expect(q.limit).toBe(500);
    const feed = memoryFeed(st, { ...q, limit: 5 });
    expect(feed.total).toBe(11);
    expect(feed.entries.length).toBe(5);
    expect(feed.entries.every((e) => e.content.includes("number 2"))).toBe(true);
  });
});
