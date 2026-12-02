/**
 * The glance and the lists are answered from project summaries (summaries.ts, railApi.ts):
 * no project is opened for them, a list row carries no brief text, a project's sessions are
 * read by page, and on a server of workspaces none of it reaches a person outside the workspace.
 */
import { rmSync } from "node:fs";
import { foldProject, isWelcomeBrief, type ProjectEvent } from "@henosis/fleet";
import type { GlanceReport } from "@henosis/protocol";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RailSummary, SessionPage, SessionRow } from "../src/railApi.js";
import { HenosisServer } from "../src/server.js";
import { factsOfEvents, factsOfState, summaryDoc } from "../src/summaries.js";
import { type Harness, harness, pause } from "./harness.js";

const P = "acme-main";

describe("the glance and the lists read summaries", () => {
  let h: Harness;
  let closed = false;
  let again: HenosisServer | null = null;

  beforeAll(async () => {
    h = await harness(new ScriptedModel());
    await h.workspace("Acme", "ana", ["bo", "cy"]);
    await h.workspace("Zeta", "zed");
    // One session that finishes, one that waits on a release gate, one that is private.
    const ana = await h.join("ana", "Ana", P, "s-done", "Build a doubling helper");
    ana.send({ type: "directive", input: { text: "Build a doubling helper" } });
    await ana.wait(() =>
      ana.events().find((e) => e.kind === "agent.turn.ended" && e.payload.reason === "done"),
    );
    const bo = await h.join("bo", "Bo", P, "s-wait", "Ship the helper");
    bo.send({ type: "directive", input: { text: "Build a doubling helper and deploy it" } });
    await bo.waitKind("approval.requested");
    const privacy = await h.call("PUT", `/api/projects/${P}/sessions/cy-secret/privacy`, "cy", {
      private: true,
    });
    expect(privacy.status).toBe(200);
    const cy = await h.join("cy", "Cy", P, "cy-secret", "Salary review");
    expect(cy.errors()).toEqual([]);
    await pause(50);
  });
  afterAll(async () => {
    if (again) await again.close();
    if (!closed) await h.close();
    else rmSync(h.root, { recursive: true, force: true });
  });

  it("the rail lists a person's projects with their counts and first rows, and nothing of a private session off their list", async () => {
    const res = await h.call("GET", "/api/rail", "bo");
    expect(res.status).toBe(200);
    const rail = res.body as RailSummary;
    expect(rail.projects.map((p) => p.projectId)).toEqual([P]);
    const acme = rail.projects[0];
    // Bo sees two sessions: Cy's private one is not his to count.
    expect(acme).toMatchObject({ orgId: "acme", sessions: 2, open: 2, live: 1 });
    expect(acme?.recent.map((r) => [r.sessionId, r.phase])).toEqual([
      ["s-wait", "waiting"],
      ["s-done", "rested"],
    ]);
    expect(rail.totals).toMatchObject({ sessions: 2, open: 2, live: 1 });
    expect(res.text).not.toContain("cy-secret");
    expect(res.text).not.toContain("Salary review");
    // Cy sees her own, marked private.
    const mine = (await h.call("GET", "/api/rail", "cy")).body as RailSummary;
    expect(mine.projects[0]).toMatchObject({ sessions: 3, open: 3, live: 1 });
    expect(mine.projects[0]?.recent.find((r) => r.sessionId === "cy-secret")?.private).toBe(true);
    // The rail is small whatever the project holds: no ledger, no brief, no log.
    expect(res.text.length).toBeLessThan(2000);
  });

  it("a person outside the workspace is told nothing of it", async () => {
    const res = await h.call("GET", "/api/rail", "zed");
    expect(res.status).toBe(200);
    const rail = res.body as RailSummary;
    expect(rail.projects.map((p) => p.orgId)).toEqual(["zeta"]);
    expect(res.text).not.toContain("acme");
    expect(res.text).not.toContain("s-wait");
    // The paged list, the one row and the ledger's pages are a project that does not exist.
    for (const path of [
      `/api/projects/${P}/sessions?limit=5`,
      `/api/projects/${P}/sessions/s-wait/row`,
      `/api/projects/${P}/events?limit=5`,
      `/api/projects/${P}?lean=1`,
    ])
      expect((await h.call("GET", path, "zed")).status, path).toBe(404);
    // Nobody at all: not signed in.
    expect((await h.call("GET", "/api/rail", null)).status).toBe(401);
    // A member off a private session's list has no row of it either.
    expect((await h.call("GET", `/api/projects/${P}/sessions/cy-secret/row`, "bo")).status).toBe(
      404,
    );
  });

  it("a list row is small and carries no brief; the brief is read with the one row", async () => {
    const list = await h.call("GET", `/api/projects/${P}/sessions`, "bo");
    const rows = list.body as SessionRow[];
    expect(rows.map((r) => r.sessionId)).toEqual(["s-done", "s-wait"]);
    expect(rows.every((r) => r.briefs.length === 0)).toBe(true);
    expect(rows.map((r) => r.phase)).toEqual(["rested", "waiting"]);
    // The row still says what a list showed before: status, who is there, the report.
    expect(rows[1]?.live).toBe("awaiting_approval");
    expect(rows[1]?.people.find((p) => p.id === "bo")?.online).toBe(true);
    expect(rows[0]?.report?.summary.startsWith("DONE")).toBe(true);
    // The whole list used to carry every session's standing brief, kilobytes each.
    expect(list.text).not.toContain("## Other agents");
    const one = await h.call("GET", `/api/projects/${P}/sessions/s-wait/row`, "bo");
    expect(one.status).toBe(200);
    const row = one.body as SessionRow;
    expect(row.briefs.some((b) => b.kind === "fleet" && isWelcomeBrief(b.brief))).toBe(true);
    expect(row.phase).toBe("waiting");
  });

  it("a project's sessions are read by page, newest first, with the counts", async () => {
    const first = (await h.call("GET", `/api/projects/${P}/sessions?limit=1`, "cy"))
      .body as SessionPage;
    expect(first.rows.map((r) => r.sessionId)).toEqual(["cy-secret"]);
    expect(first).toMatchObject({ total: 3, open: 3, live: 1 });
    expect(first.prev).toBe(first.rows[0]?.registeredSeq);
    const second = (
      await h.call("GET", `/api/projects/${P}/sessions?limit=1&before=${first.prev}`, "cy")
    ).body as SessionPage;
    expect(second.rows.map((r) => r.sessionId)).toEqual(["s-wait"]);
    const last = (
      await h.call("GET", `/api/projects/${P}/sessions?limit=5&before=${second.prev}`, "cy")
    ).body as SessionPage;
    expect(last.rows.map((r) => r.sessionId)).toEqual(["s-done"]);
    expect(last.prev).toBeNull();
    const live = (await h.call("GET", `/api/projects/${P}/sessions?phase=live`, "cy"))
      .body as SessionPage;
    expect(live.rows.map((r) => r.sessionId)).toEqual(["s-wait"]);
  });

  it("the ledger is read by page, and a windowed subscription folds to the same state", async () => {
    const whole = await h.subscribe("cy", P);
    const all = (
      whole.msgs.find((m) => m.type === "project.snapshot") as unknown as { events: ProjectEvent[] }
    ).events;
    expect(all.length).toBeGreaterThan(12);
    // A window: the state before it and the last few events.
    const s = await h.socket();
    s.send({ type: "project.subscribe", projectId: P, userId: "cy", tail: 5 });
    const snap = (await s.wait(() =>
      s.msgs.find((m) => m.type === "project.snapshot"),
    )) as never as {
      events: ProjectEvent[];
      state: ReturnType<typeof foldProject>;
      fromSeq: number;
    };
    expect(snap.events.length).toBe(5);
    expect(snap.fromSeq).toBe(snap.events[0]?.seq);
    const folded = foldProject(snap.events, snap.state);
    const full = foldProject(all);
    expect(folded.seq).toBe(full.seq);
    expect(Object.keys(folded.sessions)).toEqual(Object.keys(full.sessions));
    expect(folded.claims).toEqual(full.claims);
    expect(folded.sessions["s-wait"]?.report).toEqual(full.sessions["s-wait"]?.report);
    // The window carries no brief text; the whole ledger did.
    expect(JSON.stringify(snap.state)).not.toContain("## Other agents");
    // The events before the window are read by page, oldest first.
    const page = (
      await h.call("GET", `/api/projects/${P}/events?before=${snap.fromSeq}&limit=4`, "cy")
    ).body as { events: ProjectEvent[]; prev: number | null };
    expect(page.events.map((e) => e.seq)).toEqual(
      all
        .filter((e) => e.seq < snap.fromSeq)
        .slice(-4)
        .map((e) => e.seq),
    );
    expect(page.prev).toBe(page.events[0]?.seq);
    const lean = await h.call("GET", `/api/projects/${P}?lean=1`, "cy");
    expect(lean.text).not.toContain("## Other agents");
    expect((await h.call("GET", `/api/projects/${P}`, "cy")).text).toContain("## Other agents");
  });

  it("one pass over a ledger's events counts what the folded state counts", () => {
    const events = h.server.project(P).project.events();
    const a = factsOfEvents(events);
    const b = factsOfState(h.server.project(P).state());
    expect(a.sessions).toEqual(b.sessions.map(({ briefs: _briefs, ...s }) => s));
    expect([a.seq, a.contentions, a.claims]).toEqual([b.seq, b.contentions, b.claims]);
    expect(a.memberName("bo")).toBe(b.memberName("bo"));
  });

  it("after a restart the first glance opens no project and says what it said before", async () => {
    const glance = async (server: HenosisServer, user: string) => server.glance(user);
    const before: Record<string, GlanceReport> = {};
    for (const user of ["ana", "bo", "cy", "zed"]) before[user] = await glance(h.server, user);
    expect(before.bo?.agents).toMatchObject({ open: 2, live: 1, awaitingApproval: 1 });
    expect(before.cy?.agents.open).toBe(3);
    expect(before.ana?.needsYou).toBeGreaterThanOrEqual(1);
    await h.server.close();
    closed = true;
    const start = () =>
      new HenosisServer({
        root: h.root,
        model: new ScriptedModel(),
        tools: defaultTools(),
        tenancy: "workspaces",
        keysSecret: "a-test-secret-of-enough-length",
        envKey: false,
        offline: () => false,
        wakePauseMs: 0,
      });
    again = start();
    for (const user of ["ana", "bo", "cy", "zed"])
      expect(await glance(again, user), user).toEqual(before[user]);
    // It used to open every project of the person, and every session of each.
    expect(again.projects.size).toBe(0);
    await again.close();
    // A store written before summaries were kept: the same answer from one pass over the ledger.
    again = start();
    again.store.writeDoc(summaryDoc("acme"), null);
    again.store.writeDoc(summaryDoc("zeta"), null);
    await again.close();
    again = start();
    for (const user of ["ana", "bo", "cy", "zed"])
      expect(await glance(again, user), user).toEqual(before[user]);
    expect(again.projects.size).toBe(0);
    // The session that waits is hosted when the server first looks at its hosts, and its vote lands.
    again.sweepHosts(true);
    for (let i = 0; i < 100 && again.projects.size === 0; i++) await pause(10);
    expect([...(again.projects.get(P)?.hosts.keys() ?? [])]).toEqual(["s-wait"]);
  });
});
