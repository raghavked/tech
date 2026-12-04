/**
 * Lists that grow with a company are answered by page, filtered on the server, and from what
 * is already summarised: a workspace's members, the people and agents a group can be made of,
 * a team's page for its manager, and the usage report. Each route is for the people of the
 * workspace only.
 */
import { rmSync } from "node:fs";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HenosisServer } from "../src/server.js";
import { type Harness, harness, pause, Socket } from "./harness.js";

interface Member {
  id: string;
  name: string;
  email: string | null;
  role: string;
}
interface MembersPage {
  members: Member[];
  total: number;
  matched: number;
  admins: number;
  offset: number;
  next: number | null;
  invites: unknown[];
  canManage: boolean;
}
interface Directory {
  people: { id: string; name: string; teams: string[] }[];
  peopleTotal: number;
  peopleNext: number | null;
  peopleInAll: number;
  named: { id: string; name: string }[];
  agents: { sessionId: string; projectId: string; title: string; live: string | null }[];
  agentsTotal: number;
  agentsInAll: number;
  live: { sessionId: string }[];
  models: unknown[];
  modelsTotal: number;
}

const people = Array.from({ length: 60 }, (_, i) => `m${String(i + 1).padStart(2, "0")}`);

describe("lists by page", () => {
  let h: Harness;
  let teamId: string;
  let projectId: string;
  let quiet: string;

  beforeAll(async () => {
    h = await harness(new ScriptedModel());
    await h.workspace("Acme", "ana", people);
    await h.workspace("Beta", "zed", ["yan"]);
    const mine = (await h.call("GET", "/api/workspaces", "ana")).body as {
      workspaces: { id: string; teams: { id: string; projects: { id: string }[] }[] }[];
    };
    const team = mine.workspaces[0]?.teams[0];
    teamId = team?.id as string;
    projectId = team?.projects[0]?.id as string;
    // A second project nobody has touched: nothing below may open it.
    const made = (
      await h.call("POST", "/api/workspaces/acme/projects", "ana", { name: "Quiet", teamId })
    ).body as { workspace: { teams: { projects: { id: string; name: string }[] }[] } };
    quiet = made.workspace.teams.flatMap((t) => t.projects).find((p) => p.name === "Quiet")
      ?.id as string;
    // Two sessions in the first project: one has run a turn, one was only opened.
    const s = await h.join("ana", "Ana", projectId, "acme-s1", "Parser work");
    s.send({ type: "directive", input: { text: "Build a parser" } });
    await s.waitKind("agent.turn.ended");
    await h.join("m01", "M01", projectId, "acme-s2", "Ledger notes");
  }, 60_000);
  afterAll(() => h.close());

  it("answers a workspace's members a page at a time, filtered by name and by role", async () => {
    const first = (await h.call("GET", "/api/workspaces/acme/members", "ana")).body as MembersPage;
    expect(first.total).toBe(61);
    expect(first.matched).toBe(61);
    expect(first.members).toHaveLength(50);
    expect(first.next).toBe(50);
    expect(first.admins).toBe(1);
    // The admin first, then by name, as the whole list always was.
    expect(first.members[0]?.id).toBe("ana");
    const second = (await h.call("GET", "/api/workspaces/acme/members?offset=50", "ana"))
      .body as MembersPage;
    expect(second.members).toHaveLength(11);
    expect(second.next).toBeNull();
    const all = [...first.members, ...second.members].map((m) => m.id);
    expect(new Set(all).size).toBe(61);

    const some = (await h.call("GET", "/api/workspaces/acme/members?q=M0&limit=5", "ana"))
      .body as MembersPage;
    expect(some.matched).toBe(9);
    expect(some.total).toBe(61);
    expect(some.members.map((m) => m.id)).toEqual(["m01", "m02", "m03", "m04", "m05"]);
    expect(some.next).toBe(5);
    const admins = (await h.call("GET", "/api/workspaces/acme/members?role=admin", "ana"))
      .body as MembersPage;
    expect(admins.members.map((m) => m.id)).toEqual(["ana"]);
    // No request is answered with more than the most a page may hold.
    const greedy = (await h.call("GET", "/api/workspaces/acme/members?limit=100000", "ana"))
      .body as MembersPage;
    expect(greedy.members.length).toBeLessThanOrEqual(200);
    // A member reads the people and no invitations; a page past the end is the last page.
    const asMember = (await h.call("GET", "/api/workspaces/acme/members?offset=900", "m07"))
      .body as MembersPage;
    expect(asMember.canManage).toBe(false);
    expect(asMember.invites).toEqual([]);
    expect(asMember.members.length).toBeGreaterThan(0);
  });

  it("answers a change to a member with the page the person was looking at", async () => {
    const changed = await h.call("PUT", "/api/workspaces/acme/members/m60?q=m6&limit=5", "ana", {
      role: "admin",
    });
    expect(changed.status).toBe(200);
    const page = changed.body as MembersPage;
    expect(page.members.map((m) => `${m.id}:${m.role}`)).toEqual(["m60:admin"]);
    expect(page.admins).toBe(2);
    const back = await h.call("PUT", "/api/workspaces/acme/members/m60?q=m6", "ana", {
      role: "member",
    });
    expect((back.body as MembersPage).admins).toBe(1);
  });

  it("answers the members to nobody outside the workspace, and to nobody unsigned", async () => {
    for (const path of [
      "/api/workspaces/acme/members",
      "/api/workspaces/acme/members?q=m0&limit=5",
      "/api/chat/acme/directory",
      "/api/chat/acme/directory?q=m0&ids=ana,m01&sessions=acme-s1",
      `/api/teams/${teamId}/board`,
    ]) {
      const outside = await h.call("GET", path, "zed");
      expect(outside.status, path).toBe(404);
      expect(outside.text).not.toContain("m01");
      expect(outside.text).not.toContain("Parser");
      expect((await h.call("GET", path, null)).status, path).toBe(401);
    }
    // A team that does not exist is the same answer as one that is not yours.
    expect((await h.call("GET", "/api/teams/nope/board", "ana")).status).toBe(404);
  });

  it("answers the directory by page from the summaries, and opens no project for it", async () => {
    const first = (await h.call("GET", "/api/chat/acme/directory", "m59")).body as Directory;
    expect(first.peopleTotal).toBe(61);
    expect(first.peopleInAll).toBe(61);
    expect(first.people).toHaveLength(50);
    expect(first.peopleNext).toBe(50);
    // The person who asks is always among them: m59 sorts after the first fifty.
    expect(first.people.some((p) => p.id === "m59")).toBe(false);
    expect(first.named.map((p) => p.id)).toEqual(["m59"]);
    // The agents are the sessions the summaries list; both are there, the one at work first.
    expect(first.agents.map((a) => a.sessionId).sort()).toEqual(["acme-s1", "acme-s2"]);
    expect(first.agentsTotal).toBe(2);
    expect(first.agents.every((a) => a.projectId === projectId)).toBe(true);

    const filtered = (
      await h.call(
        "GET",
        "/api/chat/acme/directory?q=m5&limit=3&ids=m60,ana&sessions=acme-s2",
        "ana",
      )
    ).body as Directory;
    expect(filtered.peopleTotal).toBe(10);
    expect(filtered.people.map((p) => p.id)).toEqual(["m50", "m51", "m52"]);
    expect(filtered.peopleNext).toBe(3);
    // The people and the agent the page must be able to name, wherever they are in the list.
    expect(filtered.named.map((p) => p.id).sort()).toEqual(["ana", "m60"]);
    expect(filtered.agents).toEqual([]);
    expect(filtered.live.map((a) => a.sessionId)).toEqual(["acme-s2"]);
    const next = (
      await h.call("GET", "/api/chat/acme/directory?q=m5&limit=3&peopleOffset=9", "ana")
    ).body as Directory;
    expect(next.people.map((p) => p.id)).toEqual(["m59"]);
    expect(next.peopleNext).toBeNull();
    const byTitle = (await h.call("GET", "/api/chat/acme/directory?q=parser", "ana"))
      .body as Directory;
    expect(byTitle.agents.map((a) => a.sessionId)).toEqual(["acme-s1"]);
    expect(byTitle.peopleTotal).toBe(0);
    const greedy = (await h.call("GET", "/api/chat/acme/directory?limit=100000", "ana"))
      .body as Directory;
    expect(greedy.people.length).toBeLessThanOrEqual(200);
  });

  it("answers a team's page in one request: its projects, their live and latest sessions, the people and what is contended", async () => {
    const res = await h.call("GET", `/api/teams/${teamId}/board`, "ana");
    expect(res.status).toBe(200);
    const board = res.body as {
      teamId: string;
      projects: {
        projectId: string;
        name: string;
        total: number;
        open: number;
        sessions: { sessionId: string; title: string }[];
        state: {
          members: Record<string, { name: string }>;
          sessions: Record<string, unknown>;
          contentions: Record<string, unknown>;
        };
      }[];
    };
    expect(board.teamId).toBe(teamId);
    expect(board.projects.map((p) => p.projectId).sort()).toEqual([projectId, quiet].sort());
    const main = board.projects.find((p) => p.projectId === projectId);
    expect(main?.sessions.map((s) => s.sessionId)).toEqual(["acme-s1", "acme-s2"]);
    expect(main?.total).toBe(2);
    expect(Object.keys(main?.state.members ?? {})).toEqual(expect.arrayContaining(["ana", "m01"]));
    expect(Object.keys(main?.state.sessions ?? {}).sort()).toEqual(["acme-s1", "acme-s2"]);
    expect(board.projects.find((p) => p.projectId === quiet)?.sessions).toEqual([]);
    // `recent` bounds the sessions at rest it lists.
    const one = (await h.call("GET", `/api/teams/${teamId}/board?recent=1`, "ana"))
      .body as typeof board;
    const listed = one.projects.find((p) => p.projectId === projectId)?.sessions ?? [];
    expect(listed.length).toBeGreaterThanOrEqual(1);
    expect(listed.length).toBeLessThanOrEqual(2);
  });
});

describe("the usage report at size", () => {
  interface Report {
    totals: { input: number; output: number };
    bySession: { sessionId: string; usage: { input: number; output: number } }[];
    byUser: { userId: string }[];
    sessionsTotal: number;
    usersTotal: number;
    turnsCounted: number;
  }

  it("pages its two long lists, reads only the workspace asked for, and reads a session at rest once", async () => {
    const h = await harness(new ScriptedModel());
    const root = h.root;
    try {
      await h.workspace("Acme", "ana", ["bo", "cy"]);
      await h.workspace("Beta", "zed");
      const projectOf = async (who: string) =>
        (
          (await h.call("GET", "/api/workspaces", who)).body as {
            workspaces: { teams: { projects: { id: string }[] }[] }[];
          }
        ).workspaces[0]?.teams[0]?.projects[0]?.id as string;
      const acme = await projectOf("ana");
      const beta = await projectOf("zed");
      const run = async (user: string, name: string, project: string, id: string) => {
        const s = await h.join(user, name, project, id, `Work ${id}`);
        s.send({ type: "directive", input: { text: `Build a ${id} helper` } });
        await s.waitKind("agent.turn.ended");
      };
      await run("ana", "Ana", acme, "a1");
      await run("bo", "Bo", acme, "a2");
      await run("cy", "Cy", acme, "a3");
      await run("zed", "Zed", beta, "b1");

      // By page: the heaviest session first, and what the whole lists held beside it.
      const whole = (await h.call("GET", "/api/usage?org=acme", "ana")).body as Report;
      expect(whole.sessionsTotal).toBe(3);
      expect(whole.usersTotal).toBe(3);
      expect(whole.turnsCounted).toBeGreaterThanOrEqual(3);
      const page = (await h.call("GET", "/api/usage?org=acme&sessions=1&people=2", "ana"))
        .body as Report;
      expect(page.bySession).toHaveLength(1);
      expect(page.byUser).toHaveLength(2);
      expect(page.sessionsTotal).toBe(3);
      expect(page.totals).toEqual(whole.totals);
      expect(page.bySession[0]).toEqual(whole.bySession[0]);
      const rest = (await h.call("GET", "/api/usage?org=acme&sessions=5&sessionsOffset=1", "ana"))
        .body as Report;
      expect(rest.bySession.map((r) => r.sessionId)).toEqual(
        whole.bySession.slice(1).map((r) => r.sessionId),
      );
      // Another workspace's person reads their own, whatever they ask for.
      const zed = (await h.call("GET", "/api/usage?org=acme", "zed")).body as Report;
      expect(zed.bySession.map((r) => r.sessionId)).toEqual(["b1"]);
      await h.server.close();

      // A server that has just started: nothing is open, every session is at rest in the store.
      const again = new HenosisServer({
        root,
        model: new ScriptedModel(),
        tools: defaultTools(),
        tenancy: "workspaces",
        keysSecret: "a-test-secret-of-enough-length",
        envKey: false,
        // A session that came to rest is let go at the next look, not ten minutes later.
        sessionIdleMs: 0,
      });
      const base = `http://127.0.0.1:${await again.listen(0)}`;
      const usage = async (query: string, user: string) =>
        (await (await fetch(`${base}/api/usage?${query}&user=${user}`)).json()) as Report;
      try {
        const cold = await usage("org=acme", "ana");
        expect(cold.totals).toEqual(whole.totals);
        expect(cold.bySession).toEqual(whole.bySession);
        // Its three logs and its one ledger were read; the other workspace's were not.
        expect(again.usageMemo.lastRead).toEqual({ logs: 3, ledgers: 1 });
        const warm = await usage("org=acme", "ana");
        expect(warm).toEqual(cold);
        expect(again.usageMemo.lastRead).toEqual({ logs: 0, ledgers: 0 });
        expect([...again.projects.keys()]).toEqual([]);
        // A range that is not the whole log is counted from the logs, and is not kept.
        const lastTurn = await usage("org=acme&turns=1", "ana");
        expect(again.usageMemo.lastRead.logs).toBe(3);
        expect(lastTurn.sessionsTotal).toBe(3);
        expect((await usage("org=acme", "ana")).totals).toEqual(whole.totals);
        expect(again.usageMemo.lastRead).toEqual({ logs: 0, ledgers: 0 });

        // The directory is answered from the summaries too: no project is opened for it.
        const dir = (await (await fetch(`${base}/api/chat/acme/directory?user=bo`)).json()) as {
          agents: { sessionId: string; tokens: number; doing: string | null }[];
          people: { id: string }[];
        };
        expect(dir.agents.map((a) => a.sessionId).sort()).toEqual(["a1", "a2", "a3"]);
        expect(dir.agents.every((a) => a.tokens > 0 && a.doing)).toBe(true);
        expect(dir.people.map((p) => p.id).sort()).toEqual(["ana", "bo", "cy"]);
        expect([...again.projects.keys()]).toEqual([]);

        // One session works again and comes to rest: it alone is counted again, with more spent.
        const s = new Socket(base);
        await s.open();
        s.send({
          type: "join",
          sessionId: "a2",
          projectId: acme,
          branch: "main",
          actor: { id: "bo", kind: "human", name: "Bo" },
        });
        await s.wait(() => s.msgs.some((m) => m.type === "snapshot"));
        s.send({ type: "directive", input: { text: "Build a sorter helper" } });
        await s.waitKind("agent.turn.ended");
        s.ws.close();
        await pause(50);
        again.sweepHosts(true);
        expect(again.project(acme).hosts.has("a2")).toBe(false);
        const moved = await usage("org=acme", "ana");
        const sum = (r: Report) => r.totals.input + r.totals.output;
        expect(sum(moved)).toBeGreaterThan(sum(whole));
        expect(again.usageMemo.lastRead.logs).toBe(1);
        expect((await usage("org=acme", "ana")).totals).toEqual(moved.totals);
        expect(again.usageMemo.lastRead.logs).toBe(0);
      } finally {
        await again.close();
      }
    } finally {
      await h.server.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
