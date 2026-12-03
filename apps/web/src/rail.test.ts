import { describe, expect, it } from "vitest";
import type { ProjectRef } from "./api.js";
import { copy } from "./copy.js";
import {
  filterFolded,
  RAIL_BUSY_PROJECTS,
  RAIL_CARDS,
  RAIL_OPEN_PROJECTS,
  type RailLine,
  type RailProject,
  type RailSummary,
  railCounts,
  railView,
  rowOfLine,
} from "./rail.js";
import { doingOf } from "./ui.js";

let seq = 0;
const line = (over: Partial<RailLine> = {}): RailLine => {
  seq += 1;
  return {
    sessionId: `s${seq}`,
    title: `Session ${seq}`,
    ownerId: "bo",
    ownerName: "Bo",
    open: true,
    phase: "rested",
    status: "idle",
    turn: 1,
    registeredSeq: seq,
    crew: null,
    ...over,
  };
};

const project = (
  n: number,
  team: string,
  recent: RailLine[],
  open = recent.length,
): RailProject => ({
  projectId: `p${n}`,
  orgId: "acme",
  teamId: team,
  name: `Project ${n}`,
  sessions: open,
  open,
  live: recent.filter((l) => l.phase !== "rested").length,
  contentions: 0,
  claims: 0,
  recent,
});

const summaryOf = (projects: RailProject[]): RailSummary => ({
  projects,
  totals: {
    sessions: projects.reduce((n, p) => n + p.sessions, 0),
    open: projects.reduce((n, p) => n + p.open, 0),
    live: projects.reduce((n, p) => n + p.live, 0),
    contentions: 0,
  },
});

const refsOf = (projects: RailProject[]): ProjectRef[] =>
  projects.map((p) => ({
    orgId: p.orgId,
    orgName: "Acme",
    teamId: p.teamId,
    teamName: `Team ${p.teamId}`,
    projectId: p.projectId,
    name: p.name,
  }));

/** A company: 200 projects in 10 teams, 40 open sessions each, the latest 8 listed. */
function company(mine: Record<number, RailLine[]> = {}): RailProject[] {
  return Array.from({ length: 200 }, (_, i) =>
    project(
      i,
      `t${i % 10}`,
      [...(mine[i] ?? []), ...Array.from({ length: 8 }, () => line({ ownerId: "someone" }))],
      40,
    ),
  );
}

describe("what the rail shows of one summary", () => {
  it("lists every project of a small workspace with its sessions, as it always did", () => {
    const projects = [
      project(1, "t1", [line({ ownerId: "ana" }), line()]),
      project(2, "t1", []),
      project(3, "t2", [line({ phase: "working", status: "running" })]),
    ];
    const view = railView(summaryOf(projects), refsOf(projects), { me: "ana" });
    expect(view.folded).toEqual([]);
    expect(view.teams.map((t) => [t.id, t.blocks.map((b) => b.project.projectId)])).toEqual([
      ["t1", ["p1", "p2"]],
      ["t2", ["p3"]],
    ]);
    // Sessions at rest that are not the reader's are listed too: the team is small.
    expect(view.teams[0]?.blocks[0]?.cards).toHaveLength(2);
    expect(view.shown).toBe(3);
  });

  it("draws a screen of a company's rail, not all of it: the reader's own and the live first, the rest behind a count", () => {
    const own = line({ ownerId: "ana", phase: "rested" });
    const waiting = line({ ownerId: "bo", phase: "waiting", status: "awaiting_approval" });
    const projects = company({ 57: [own], 121: [waiting] });
    const view = railView(summaryOf(projects), refsOf(projects), { me: "ana" });
    const drawn = view.teams.flatMap((t) => t.blocks);
    // 200 projects, 1,600 lines: two blocks and two cards are drawn, 198 projects fold.
    expect(drawn.map((b) => b.project.projectId)).toEqual(["p57", "p121"]);
    expect(view.shown).toBe(2);
    expect(view.folded).toHaveLength(198);
    expect(view.folded[0]?.projectId).toBe("p0");
    // The reader's own project comes before one that is merely live, and each says what is left.
    expect(drawn[0]?.cards).toEqual([own]);
    expect(drawn[0]?.more).toBe(39);
    expect(view.teams.map((t) => t.name)).toEqual(["Team t7", "Team t1"]);
  });

  it("keeps the project and the session on screen on the rail, whatever else there is", () => {
    const here = line({ ownerId: "someone" });
    const projects = company({ 9: [here] });
    const view = railView(summaryOf(projects), refsOf(projects), {
      me: "ana",
      activeProject: "p9",
      activeSession: here.sessionId,
    });
    expect(view.teams.flatMap((t) => t.blocks).map((b) => b.project.projectId)).toEqual(["p9"]);
    expect(view.teams[0]?.blocks[0]?.cards).toEqual([here]);
  });

  it("stops at a screen of projects even when every project has something live", () => {
    const projects = company(
      Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [
          i,
          Array.from({ length: 9 }, () => line({ phase: "working", status: "running" })),
        ]),
      ),
    );
    const view = railView(summaryOf(projects), refsOf(projects), { me: "ana" });
    const drawn = view.teams.flatMap((t) => t.blocks);
    expect(drawn).toHaveLength(RAIL_BUSY_PROJECTS);
    expect(drawn.every((b) => b.cards.length === RAIL_CARDS)).toBe(true);
    expect(view.folded).toHaveLength(200 - RAIL_BUSY_PROJECTS);
    expect(view.shown).toBe(RAIL_BUSY_PROJECTS * RAIL_CARDS);
    expect(RAIL_OPEN_PROJECTS).toBeGreaterThan(RAIL_BUSY_PROJECTS);
  });

  it("orders a project's cards: what waits, then what works, then what rests, the reader's own first", () => {
    const rested = line({ ownerId: "ana" });
    const working = line({ phase: "working", status: "running" });
    const waitingTheirs = line({ phase: "waiting", status: "blocked" });
    const waitingMine = line({ ownerId: "ana", phase: "waiting", status: "awaiting_approval" });
    const closed = line({ open: false });
    const projects = [project(1, "t1", [rested, working, closed, waitingTheirs, waitingMine])];
    const view = railView(summaryOf(projects), refsOf(projects), { me: "ana" });
    expect(view.teams[0]?.blocks[0]?.cards).toEqual([waitingMine, waitingTheirs, working, rested]);
  });

  it("searches every project by name and every listed session by what the caller matches", () => {
    const hit = line({ title: "Fix the rounding in tax totals" });
    const projects = company({ 3: [hit] });
    const match = (l: RailLine) => l.title.toLowerCase().includes("rounding");
    const view = railView(summaryOf(projects), refsOf(projects), {
      me: "ana",
      needle: "rounding",
      match,
    });
    expect(view.teams.flatMap((t) => t.blocks).map((b) => b.cards)).toEqual([[hit]]);
    expect(view.folded).toEqual([]);
    // A project's name matches without any session: the first matches are drawn, the rest named.
    const named = railView(summaryOf(projects), refsOf(projects), {
      me: "ana",
      needle: "project 1",
      match: () => false,
    });
    const total = named.teams.flatMap((t) => t.blocks).length + named.folded.length;
    expect(total).toBe(111); // "Project 1", "Project 10" to "19", "Project 100" to "199"
    expect(named.teams.flatMap((t) => t.blocks)).toHaveLength(RAIL_BUSY_PROJECTS);
  });

  it("lists the person's projects from /api/me until the first summary answers", () => {
    const projects = [project(1, "t1", []), project(2, "t1", [])];
    const view = railView(null, refsOf(projects), { me: "ana" });
    expect(view.teams[0]?.blocks.map((b) => b.project.name)).toEqual(["Project 1", "Project 2"]);
    expect(view.shown).toBe(0);
  });

  it("filters the folded projects by name or id", () => {
    const projects = company();
    expect(filterFolded(projects, "  ").length).toBe(200);
    expect(filterFolded(projects, "Project 19").map((p) => p.projectId)).toEqual([
      "p19",
      "p190",
      "p191",
      "p192",
      "p193",
      "p194",
      "p195",
      "p196",
      "p197",
      "p198",
      "p199",
    ]);
    expect(filterFolded(projects, "p7").map((p) => p.projectId)).toContain("p70");
  });
});

describe("the rail's two figures", () => {
  it("counts what works and what waits from the server's own live figure", () => {
    const projects = [
      project(1, "t1", [
        line({ phase: "working", status: "running" }),
        line({ phase: "waiting", status: "awaiting_approval" }),
        line(),
      ]),
      project(2, "t1", [line({ phase: "working", status: "running" })], 1215),
    ];
    // 1,217 open sessions, three of them live: the heading says three, not 1,217.
    expect(railCounts(summaryOf(projects))).toEqual({
      working: 2,
      waiting: 1,
      live: 3,
      open: 1218,
      projects: 2,
    });
    expect(railCounts(null)).toMatchObject({ working: 0, waiting: 0, live: 0 });
  });

  it("says them in words a person can check, and nothing when there is nothing", () => {
    expect(copy.scale.rail.counts(12, 3)).toBe("12 working, 3 waiting on you");
    expect(copy.scale.rail.counts(1215, 0)).toBe("1,215 working");
    expect(copy.scale.rail.counts(0, 2)).toBe("2 waiting on you");
    expect(copy.scale.rail.counts(0, 0)).toBe("");
    expect(copy.scale.home.counts(2, 0, 10000, 200)).toBe(
      "2 sessions working, nothing waiting on you. 10,000 open across 200 projects.",
    );
    expect(copy.scale.counts.needs(3, 1, 5962)).toBe("3 approvals, 1 plan, 5,962 contentions");
    expect(copy.scale.counts.capped(30527)).toBe("99+");
  });
});

describe("a card drawn from a summary line", () => {
  it("is a row with the owner's name and no report, and says where the session stands", () => {
    const waiting = rowOfLine(
      line({ phase: "waiting", status: "awaiting_approval", pending: 2, title: "Ship it" }),
    );
    expect(waiting).toMatchObject({ live: "awaiting_approval", report: null, pending: 2 });
    expect(waiting.people).toEqual([
      { id: "bo", name: "Bo", role: "owner", online: false, driving: false },
    ]);
    expect(doingOf(waiting)).toEqual({ lead: "waiting on", text: "an approval · Ship it" });
    const rested = rowOfLine(line({ turn: 4 }));
    expect(rested.live).toBeNull();
    expect(doingOf(rested)).toEqual({ lead: "at rest", text: "after 4 turns" });
    // A session nobody has asked anything of yet waits for a goal, as it always read.
    expect(doingOf(rowOfLine(line({ turn: 0 })))).toEqual({ lead: "waiting for", text: "a goal" });
    expect(rowOfLine(line({ ownerName: undefined })).people).toEqual([]);
  });
});
