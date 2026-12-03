import { describe, expect, it } from "vitest";
import type { MemoryFeed, SessionRow } from "./api.js";
import { applyPresenceDelta } from "./client.js";
import { copy } from "./copy.js";
import { mergeFeeds } from "./memoryFeed.js";
import { matchName, mergeRows, pageOf, takeMatches } from "./paged.js";
import { shownTicks, TICK_ROOM } from "./replay.js";

const row = (sessionId: string, registeredSeq: number, title = sessionId): SessionRow =>
  ({ sessionId, registeredSeq, title, open: true }) as SessionRow;

describe("lists by page", () => {
  it("cuts one page of a list and says where it sits", () => {
    const people = Array.from({ length: 250 }, (_, i) => `person ${i}`);
    expect(pageOf(people, 0, 10)).toMatchObject({ from: 1, to: 10, total: 250, pages: 25 });
    expect(pageOf(people, 24, 10).rows).toEqual(people.slice(240));
    // A page past the end is the last page: a filter that shortens the list never strands it.
    expect(pageOf(people, 99, 10)).toMatchObject({ page: 24, from: 241, to: 250 });
    expect(pageOf([], 0, 10)).toMatchObject({ rows: [], from: 0, to: 0, pages: 1 });
  });

  it("holds every row once, the newer read winning, newest first", () => {
    const older = [row("a", 1, "old title"), row("b", 2)];
    const head = [row("c", 3), row("a", 1, "new title")];
    expect(mergeRows(older, head).map((r) => [r.sessionId, r.title])).toEqual([
      ["c", "c"],
      ["b", "b"],
      ["a", "new title"],
    ]);
  });

  it("matches a name on every word typed, in any field", () => {
    expect(matchName("", "Ana")).toBe(true);
    expect(matchName("ana ok", "Ana Okafor", "ana@example.test")).toBe(true);
    expect(matchName("okafor example", "Ana Okafor", "ana@example.test")).toBe(true);
    expect(matchName("bo", "Ana Okafor", null, undefined)).toBe(false);
  });

  it("answers a typeahead with the first matches and how many more there are", () => {
    const people = Array.from({ length: 1000 }, (_, i) => ({
      id: `u${i}`,
      name: i % 100 === 0 ? `Sana ${i}` : `Person ${i} Sana`,
    }));
    const hit = takeMatches(people, "sana", (p) => [p.name, p.id], 30);
    // A thousand people match; thirty are listed, the names that begin with the query first.
    expect(hit.total).toBe(1000);
    expect(hit.rows).toHaveLength(30);
    expect(hit.more).toBe(970);
    expect(hit.rows.slice(0, 10).every((p) => p.name.startsWith("Sana"))).toBe(true);
    expect(takeMatches(people, "", (p) => [p.name], 30)).toMatchObject({ more: 970 });
    expect(takeMatches(people, "u999", (p) => [p.name, p.id], 30).rows).toEqual([people[999]]);
    expect(copy.scale.lists.moreMatches(970)).toBe(
      "970 more match. Type more of the name to narrow them.",
    );
  });

  it("words the older control by what is left", () => {
    expect(copy.scale.lists.older(30, 210)).toBe("Show 30 older of 210");
    expect(copy.scale.lists.older(7, 7)).toBe("Show the last 7");
    expect(copy.scale.lists.older(1, 1)).toBe("Show the last one");
    expect(copy.scale.lists.shownOf(30, 240, "sessions")).toBe("Showing 30 of 240 sessions");
    expect(copy.scale.lists.page(11, 20, 1000)).toBe("11 to 20 of 1,000");
    expect(copy.scale.lists.liveFirst(3, 240)).toBe("3 live of 240 sessions");
  });
});

describe("a memory feed read by page", () => {
  const entry = (id: string, seq: number) => ({ id, seq }) as MemoryFeed["entries"][number];
  const conflict = (id: string) => ({ id }) as MemoryFeed["conflicts"][number];
  it("joins an older page under the newer one, each entry and conflict once", () => {
    const newer = {
      entries: [entry("c", 3), entry("d", 4)],
      conflicts: [conflict("k1")],
      total: 4,
      prev: 3,
    } as MemoryFeed;
    const older = {
      entries: [entry("a", 1), entry("b", 2), entry("c", 3)],
      conflicts: [conflict("k1"), conflict("k0")],
      total: 4,
      prev: null,
    } as MemoryFeed;
    const all = mergeFeeds(newer, older);
    expect(all.entries.map((e) => e.id)).toEqual(["a", "b", "c", "d"]);
    expect(all.conflicts.map((c) => c.id)).toEqual(["k1", "k0"]);
    expect(all.prev).toBeNull();
    expect(all.total).toBe(4);
  });
});

describe("presence as changes", () => {
  const who = (id: string, online = true) =>
    ({
      actor: { id, name: id, kind: "human" },
      role: "contributor",
      branch: "main",
      status: "",
      online,
    }) as Parameters<typeof applyPresenceDelta>[0][number];
  it("yields the list a whole presence message would carry", () => {
    const first = [who("ana"), who("bo"), who("cy")];
    const next = applyPresenceDelta(first, {
      upsert: [who("bo", false), who("abe")],
      remove: ["cy"],
    });
    expect(next.map((p) => [p.actor.id, p.online])).toEqual([
      ["abe", true],
      ["ana", true],
      ["bo", false],
    ]);
    // Nothing changed: the same people, and the list handed in is not touched.
    expect(applyPresenceDelta(first, { upsert: [], remove: [] })).toEqual(first);
    expect(first).toHaveLength(3);
  });
});

describe("the turn scrubber at any length", () => {
  const marks = (n: number, gates: number[] = []) =>
    Array.from({ length: n }, (_, i) => ({ gate: gates.includes(i) }));
  it("draws every turn of a short session", () => {
    expect(shownTicks(marks(12), 11, null, 600)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("draws no more marks than the track has room for, at 200 turns and at 2,000", () => {
    for (const [n, room] of [
      [200, 640],
      [200, 300],
      [2000, 640],
      [2000, 120],
    ] as const) {
      const ticks = shownTicks(marks(n, [5, 6, 7, 150]), 87, 42, room);
      // Never wider than the track: this is what ran 666 px past the page.
      expect(ticks.length * TICK_ROOM, `${n} turns in ${room}px`).toBeLessThanOrEqual(
        room + 4 * TICK_ROOM,
      );
      // The first turn, the one in view, the one under the pointer and now are always there.
      for (const must of [0, 87, 42, n - 1]) expect(ticks).toContain(must);
      expect([...ticks].sort((a, b) => a - b)).toEqual(ticks);
      expect(new Set(ticks).size).toBe(ticks.length);
    }
  });

  it("keeps a release gate on the track without crowding the one before it", () => {
    const ticks = shownTicks(marks(200, [100, 101, 102, 103]), 199, null, 300);
    expect(ticks.filter((i) => i >= 100 && i <= 103)).toEqual([100]);
  });
});
