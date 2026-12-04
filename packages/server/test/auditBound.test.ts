/**
 * The audit trail a page at a time without the whole trail in memory (auditIndex.ts): a page
 * and its count are what sorting every row would give, for every filter; the rows kept are a
 * bounded few; and a page reads the logs of the sessions on it, not of every session.
 */
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AuditQuery, type AuditRow, blankRow, compareRows, firstRows } from "../src/audit.js";
import { FirstRows, indexCount, indexMayMatch, indexRows, RowsKept } from "../src/auditIndex.js";
import { type Harness, harness } from "./harness.js";

const ids = (rows: AuditRow[]) => rows.map((r) => r.id);

describe("the figures kept of a session's rows", () => {
  const row = (n: number, more: Partial<AuditRow> = {}): AuditRow =>
    blankRow({
      id: `r${n}`,
      kind: "turn",
      orgId: "acme",
      projectId: "p1",
      sessionId: "s1",
      at: 1000 + n,
      ...more,
    });
  const rows = [
    row(1, { askedBy: [{ id: "ana", name: "Ana" }], agent: "Builder" }),
    row(2, {
      askedBy: [
        { id: "ana", name: "Ana" },
        { id: "bo", name: "Bo" },
      ],
      destinations: ["api.Example.com"],
      actions: ["sent"],
    }),
    row(3, { askedBy: [{ id: "bo", name: "Bo" }], kind: "council", at: null }),
  ];
  const index = indexRows("k", "p1", "s1", rows);

  it("says what cannot match and counts what it can say exactly", async () => {
    const { matches } = await import("../src/audit.js");
    const questions: AuditQuery[] = [
      {},
      { person: "ana" },
      { person: "bo" },
      { person: "cy" },
      { agent: "turn" },
      { agent: "builder" },
      { agent: "council" },
      { agent: "desk" },
      { action: "sent" },
      { action: "ran" },
      { destination: "example" },
      { destination: "nowhere" },
      { project: "p1" },
      { project: "p2" },
      { session: "s1" },
      { session: "s2" },
      { from: 1001 },
      { from: 1002 },
      { from: 2000 },
      { to: 1001 },
      { to: 5 },
      { from: 1000, to: 3000 },
      { person: "ana", agent: "builder" },
      { person: "bo", from: 1002 },
      { changed: true },
    ];
    for (const q of questions) {
      const truth = rows.filter((r) => matches(r, q)).length;
      if (truth > 0) expect(indexMayMatch(index, q), JSON.stringify(q)).toBe(true);
      const said = indexCount(index, q);
      if (said !== null) expect(said, JSON.stringify(q)).toBe(truth);
      if (!indexMayMatch(index, q)) expect(truth, JSON.stringify(q)).toBe(0);
    }
    // What the figures can say without the rows.
    expect(indexCount(index, {})).toBe(3);
    expect(indexCount(index, { person: "ana" })).toBe(2);
    expect(indexCount(index, { agent: "Builder" })).toBe(1);
    expect(indexCount(index, { destination: "example" })).toBeNull();
    expect(indexCount(index, { from: 1001 })).toBeNull();
    expect(indexMayMatch(index, { person: "cy" })).toBe(false);
    expect(indexMayMatch(index, { from: 2000 })).toBe(false);
    // `after`: a session whose rows all come before that row has none to give; one whose
    // rows all follow it is counted whole; one it falls inside is read.
    const timed = indexRows("k", "p1", "s1", rows.slice(0, 2));
    expect(indexMayMatch(timed, {}, row(0, { at: 500 }))).toBe(false);
    expect(indexCount(timed, {}, row(9, { at: 5000 }))).toBe(2);
    expect(indexCount(timed, {}, row(9, { at: 1002 }))).toBeNull();
    // A row that names another project than its session's: nothing is taken on trust.
    const odd = indexRows("k", "p1", "s1", [row(1, { projectId: "p9" })]);
    expect(indexCount(odd, {})).toBeNull();
    expect(indexMayMatch(odd, { project: "p9" })).toBe(true);
  });

  it("keeps the first rows of a stream exactly as sorting all of them would", () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      row(i, { at: i % 7 === 0 ? null : (i * 7919) % 211, sessionId: `s${i % 5}` }),
    );
    const sorted = [...many].sort(compareRows);
    for (const keep of [0, 1, 10, 299, 300, 400]) {
      const first = new FirstRows(keep);
      for (const r of many) first.add(r);
      expect(ids(first.rows)).toEqual(ids(sorted.slice(0, keep)));
      expect(first.total).toBe(300);
      expect(ids(firstRows(many, keep).rows)).toEqual(ids(first.rows));
    }
    const after = sorted[120] as AuditRow;
    const next = new FirstRows(25, after);
    for (const r of many) next.add(r);
    expect(ids(next.rows)).toEqual(ids(sorted.slice(121, 146)));
    expect(next.total).toBe(300 - 121);
    // Full of later rows: nothing as early as this can be kept.
    const full = new FirstRows(2);
    full.add(row(1, { at: 900 }));
    expect(full.cannotKeep(100)).toBe(false);
    full.add(row(2, { at: 800 }));
    expect(full.cannotKeep(100)).toBe(true);
    expect(full.cannotKeep(800)).toBe(false);
    expect(new FirstRows(0).cannotKeep(1e15)).toBe(true);
  });

  it("keeps the rows of the sessions read last and no more than its bound", () => {
    const kept = new RowsKept(10);
    const some = (n: number) => Array.from({ length: n }, (_, i) => row(i));
    kept.set("a", "k1", some(4));
    kept.set("b", "k1", some(4));
    expect(kept.rows).toBe(8);
    // Read again: the last to go.
    expect(kept.get("a", "k1")).toHaveLength(4);
    kept.set("c", "k1", some(4));
    expect(kept.rows).toBeLessThanOrEqual(10);
    expect(kept.get("b", "k1")).toBeNull();
    expect(kept.get("a", "k1")).toHaveLength(4);
    // A log that moved since is not answered from what was kept.
    expect(kept.get("a", "k2")).toBeNull();
    // More rows than the bound: not kept at all.
    kept.set("d", "k1", some(50));
    expect(kept.get("d", "k1")).toBeNull();
    expect(kept.rows).toBeLessThanOrEqual(10);
  });
});

describe("a page of a long trail", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 30, 10, 0);
  const people = ["ana", "bo", "cy"];
  const projects: string[] = [];
  const reader = { userId: "ana", admin: true, leads: () => true };

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), {
      now: () => clock,
      sessionIdleMs: 0,
      auditRowsKept: 12,
    });
    await h.workspace("Acme", "ana", ["bo", "cy"]);
    await h.workspace("Beta", "zed");
    const first = h.server.orgs.projectsFor("ana")[0]?.projectId as string;
    projects.push(first, h.server.orgs.createProject("acme", "Second").id);
    // Thirty sessions over two projects, one to three turns each, asked for by three people.
    for (let i = 0; i < 30; i++) {
      const projectId = projects[i % 2] as string;
      const owner = people[i % 3] as string;
      const sessionId = `long-${String(i).padStart(2, "0")}`;
      const host = h.server.host(sessionId, `Work ${i}`, projectId, owner);
      host.session.join("main", { id: owner, kind: "human", name: owner }, "owner");
      for (let t = 0; t <= i % 3; t++) {
        clock += 60_000;
        host.session.directive("main", owner, { text: `Build helper ${i} part ${t}` });
        await host.drive();
      }
    }
    for (let i = 0; i < 40; i++) {
      clock += 30_000;
      h.server.governance.recordAdmin("acme", people[i % 3] as string, "seeded", `Act ${i}`);
    }
  }, 120_000);
  afterAll(async () => {
    await h.close();
  });

  it("answers every page and count as sorting the whole trail would", () => {
    const g = h.server.governance;
    const mid = clock - 20 * 60_000;
    const questions: AuditQuery[] = [
      {},
      { person: "bo" },
      { person: "nobody" },
      { agent: "turn" },
      { agent: "admin" },
      { project: projects[1] },
      { session: "long-07" },
      { from: mid },
      { to: mid },
      { from: mid - 600_000, to: mid },
      { changed: true },
      { action: "wrote" as never },
      { destination: "example" },
      { person: "cy", project: projects[0] },
      { person: "ana", agent: "turn", to: mid },
    ];
    for (const q of questions) {
      const all = g.query("acme", reader, q);
      for (const [offset, limit] of [
        [0, 5],
        [0, 50],
        [3, 7],
        [20, 10],
        [all.length, 5],
        [0, 500],
      ] as const) {
        const page = g.queryPage("acme", reader, q, { offset, limit });
        const what = `${JSON.stringify(q)} at ${offset}+${limit}`;
        expect(page.total, what).toBe(all.length);
        expect(ids(page.rows), what).toEqual(ids(all.slice(offset, offset + limit)));
      }
      // An export walks the trail by "the rows after this one".
      const walked: string[] = [];
      let after: AuditRow | null = null;
      for (let guard = 0; guard < 100; guard++) {
        const page = g.queryPage("acme", reader, q, { limit: 7, after });
        expect(page.total, JSON.stringify(q)).toBe(all.length - walked.length);
        if (page.rows.length === 0) break;
        walked.push(...ids(page.rows));
        after = page.rows[page.rows.length - 1] as AuditRow;
      }
      expect(walked, JSON.stringify(q)).toEqual(ids(all));
    }
    // A lead reads the projects they lead, counted the same way.
    const lead = { userId: "bo", admin: false, leads: (p: string) => p === projects[1] };
    const mine = g.query("acme", lead, {});
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((r) => r.projectId === projects[1])).toBe(true);
    const page = g.queryPage("acme", lead, {}, { offset: 0, limit: 10 });
    expect(page.total).toBe(mine.length);
    expect(ids(page.rows)).toEqual(ids(mine.slice(0, 10)));
  });

  it("keeps a bounded few rows, and reads only the logs a page needs", () => {
    const g = h.server.governance;
    // The sessions are at rest and let go: their rows can only come from their stored logs.
    h.server.sweepHosts(true);
    g.queryPage("acme", reader, {}, { offset: 0, limit: 5 });
    const held = g.sessionRowsHeld();
    expect(held.indexed).toBe(30);
    expect(held.rows).toBeLessThanOrEqual(12);
    // Every row of the trail asked for at once is still answered, and still nothing more is kept.
    expect(g.query("acme", reader, {}).length).toBe(g.queryPage("acme", reader, {}).total);
    expect(g.sessionRowsHeld().rows).toBeLessThanOrEqual(12);

    const all = g.query("acme", reader, {});
    const firstTurn = all.findIndex((r) => r.kind === "turn");
    expect(firstTurn).toBeGreaterThanOrEqual(40);
    const store = h.server.store;
    const real = store.readLog.bind(store);
    const read: string[] = [];
    store.readLog = (kind, id) => {
      if (kind === "session") read.push(id);
      return real(kind, id);
    };
    try {
      // The first page is the forty recorded acts: no session's log is read for it, and the
      // count is the whole trail's.
      const top = g.queryPage("acme", reader, {}, { offset: 0, limit: 5 });
      expect(top.rows.every((r) => r.kind === "admin")).toBe(true);
      expect(top.total).toBe(all.length);
      expect(read).toEqual([]);
      // A page that reaches into the sessions reads the latest few of them.
      const deeper = g.queryPage("acme", reader, {}, { offset: firstTurn, limit: 4 });
      expect(deeper.rows.every((r) => r.kind === "turn")).toBe(true);
      expect(new Set(read).size).toBeLessThanOrEqual(6);
      // One person's runs: only the sessions that person asked in can be read.
      read.length = 0;
      const bo = g.queryPage("acme", reader, { person: "bo", agent: "turn" }, { limit: 50 });
      expect(bo.rows.length).toBe(bo.total);
      expect(bo.rows.every((r) => r.askedBy.some((p) => p.id === "bo"))).toBe(true);
      expect(new Set(read).size).toBeLessThanOrEqual(10);
      expect(read.every((id) => Number(id.slice(-2)) % 3 === 1)).toBe(true);
    } finally {
      store.readLog = real;
    }
  });
});
