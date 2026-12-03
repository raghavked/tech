/**
 * Teams and leads on a server of workspaces (teamsApi.ts, orgs.ts `teamPlaces`). Acme has an
 * admin (Ana) and four members; Zed is in another workspace. A team nobody was placed in is
 * open to the whole workspace, as before; once it has members they work in its projects, its
 * lead owns there, and everyone else in the workspace reads.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditRow } from "../src/audit.js";
import { OrgRegistry } from "../src/orgs.js";
import { FileStore } from "../src/store/index.js";
import type { PeoplePage } from "../src/teamsApi.js";
import { type Harness, harness } from "./harness.js";

const W = (rest = "") => `/api/workspaces/acme${rest}`;

describe("a team places people once it has members", () => {
  it("leaves a workspace where no team has members as it was", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-teams-"));
    const orgs = new OrgRegistry(new FileStore(root));
    orgs.tenancy = "workspaces";
    const org = orgs.createWorkspace({ userId: "ana", name: "Ana" }, "Acme");
    orgs.acceptInvite(orgs.createInvite(org.id, "ana").token, { userId: "bo", name: "Bo" });
    const team = org.teams[0]?.id as string;
    const project = org.teams[0]?.projects[0]?.id as string;
    const ref = { orgId: org.id, teamId: team, projectId: project };
    expect(orgs.teamsPlace(org.id)).toBe(false);
    expect(orgs.sessionRole("bo", ref, null)).toBe("contributor");
    expect(orgs.contributes("bo", ref)).toBe(true);
    expect(orgs.memoryRole("bo", org.id, { teamId: team })).toBe("contributor");
    rmSync(root, { recursive: true });
  });

  it("makes the team's members contributors, its lead an owner, and everyone else a reader", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-teams-"));
    const orgs = new OrgRegistry(new FileStore(root));
    orgs.tenancy = "workspaces";
    const org = orgs.createWorkspace({ userId: "ana", name: "Ana" }, "Acme");
    for (const who of ["bo", "cy", "dee"])
      orgs.acceptInvite(orgs.createInvite(org.id, "ana").token, { userId: who, name: who });
    const general = org.teams[0]?.id as string;
    const main = org.teams[0]?.projects[0]?.id as string;
    const payments = orgs.createTeam(org.id, "Payments").id;
    const api = orgs.createProject(org.id, "API", payments).id;
    orgs.setTeamPlace(org.id, payments, "bo", "lead");
    orgs.setTeamPlace(org.id, payments, "cy", "member");
    const inPayments = { orgId: org.id, teamId: payments, projectId: api };
    const inGeneral = { orgId: org.id, teamId: general, projectId: main };
    expect(orgs.teamPlaces(payments)).toBe(true);
    expect(orgs.sessionRole("bo", inPayments, null)).toBe("owner");
    expect(orgs.sessionRole("cy", inPayments, null)).toBe("contributor");
    expect(orgs.sessionRole("dee", inPayments, null)).toBe("observer");
    expect(orgs.contributes("dee", inPayments)).toBe(false);
    // An admin of the workspace owns everywhere, placed or not.
    expect(orgs.sessionRole("ana", inPayments, null)).toBe("owner");
    // A session a reader owns from before stays theirs.
    expect(orgs.sessionRole("dee", inPayments, "dee")).toBe("owner");
    // The team nobody was placed in is still everyone's: a company moves one team at a time.
    expect(orgs.teamPlaces(general)).toBe(false);
    expect(orgs.sessionRole("dee", inGeneral, null)).toBe("contributor");
    expect(orgs.sessionRole("bo", inGeneral, null)).toBe("contributor");
    // Memory follows: the team's own write, the rest read; the workspace's own is everyone's.
    expect(orgs.memoryRole("cy", org.id, { teamId: payments })).toBe("contributor");
    expect(orgs.memoryRole("bo", org.id, { teamId: payments })).toBe("owner");
    expect(orgs.memoryRole("dee", org.id, { teamId: payments })).toBe("observer");
    expect(orgs.memoryRole("dee", org.id, { projectId: api })).toBe("observer");
    expect(orgs.memoryRole("dee", org.id)).toBe("contributor");
    // Everyone in the workspace still sees every project of it, with what they may do there.
    expect(
      orgs
        .projectsFor("dee")
        .map((p) => [p.projectId, p.role])
        .sort(),
    ).toEqual(
      [
        [api, "observer"],
        [main, "contributor"],
      ].sort(),
    );
    // Taking the last member out opens the team again.
    orgs.setTeamPlace(org.id, payments, "bo", null);
    orgs.setTeamPlace(org.id, payments, "cy", null);
    expect(orgs.teamPlaces(payments)).toBe(false);
    expect(orgs.sessionRole("dee", inPayments, null)).toBe("contributor");
    // A team is not a way into the workspace, and a team of another workspace is no team here.
    expect(() => orgs.setTeamPlace(org.id, payments, "stranger", "member")).toThrow(
      /not in this workspace/,
    );
    expect(() => orgs.setTeamPlace(org.id, "nope", "bo", "member")).toThrow(
      /not in this workspace/,
    );
    // What a person's memberships say survives a reload of the documents.
    orgs.setTeamPlace(org.id, payments, "bo", "lead");
    const again = new OrgRegistry(new FileStore(root));
    again.tenancy = "workspaces";
    expect(again.sessionRole("bo", inPayments, null)).toBe("owner");
    expect(again.sessionRole("dee", inPayments, null)).toBe("observer");
    rmSync(root, { recursive: true });
  });
});

describe("teams over HTTP and the socket", () => {
  let h: Harness;
  let payments: string;
  let api: string;
  const people = async (user: string, q = "") =>
    (await h.call("GET", W(`/people${q}`), user)).body as PeoplePage;
  const rows = async () =>
    (
      (await h.call("GET", "/api/governance/acme/audit?agent=admin&limit=200", "ana")).body as {
        rows: AuditRow[];
      }
    ).rows;

  beforeAll(async () => {
    h = await harness(new ScriptedModel());
    await h.workspace("Acme", "ana", ["bo", "cy", "dee", "eve"]);
    await h.workspace("Beta", "zed");
    expect((await h.call("POST", W("/teams"), "ana", { name: "Payments" })).status).toBe(201);
    const ws = (await h.call("GET", W(), "ana")).body as {
      workspace: { teams: { id: string; name: string }[] };
    };
    payments = ws.workspace.teams.find((t) => t.name === "Payments")?.id as string;
    const made = await h.call("POST", W("/projects"), "ana", { name: "API", teamId: payments });
    expect(made.status).toBe(201);
    api = (
      made.body as { workspace: { teams: { id: string; projects: { id: string }[] }[] } }
    ).workspace.teams.find((t) => t.id === payments)?.projects[0]?.id as string;
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers a person outside the workspace 404 on every route, and nobody without a name", async () => {
    const probes: [string, string, unknown?][] = [
      ["GET", W("/people")],
      ["PUT", W(`/teams/${payments}/members/zed`), { role: "lead" }],
      ["DELETE", W(`/teams/${payments}/members/bo`)],
      ["GET", W("/orphans")],
      ["POST", W("/orphans/some-session/take"), {}],
    ];
    for (const [method, path, body] of probes) {
      const res = await h.call(method, path, "zed", body);
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 404`);
      expect(res.text).toContain("That workspace does not exist.");
      expect(res.text).not.toContain("Payments");
      // A workspace that is not there answers the same.
      expect((await h.call(method, path.replace("acme", "nowhere"), "zed", body)).status).toBe(404);
      expect((await h.call(method, path, null, body)).status).toBe(401);
    }
    // Zed was placed nowhere by trying.
    expect(h.server.orgs.isMember("zed", "acme")).toBe(false);
    expect(h.server.orgs.teamPlaces(payments)).toBe(false);
  });

  it("lets an admin place people, and refuses a member who would place themselves", async () => {
    // A member cannot make themselves a lead, nor a member, nor anyone else anything.
    for (const role of ["lead", "member"]) {
      const res = await h.call("PUT", W(`/teams/${payments}/members/bo`), "bo", { role });
      expect(res.status).toBe(403);
      expect((res.body as { error: string }).error).toBe(
        "Only an admin of the workspace or a lead of Payments can change who is in it.",
      );
    }
    expect(
      (await h.call("PUT", W(`/teams/${payments}/members/cy`), "bo", { role: "member" })).status,
    ).toBe(403);
    expect((await h.call("DELETE", W(`/teams/${payments}/members/cy`), "bo")).status).toBe(403);
    expect(h.server.orgs.teamPlaces(payments)).toBe(false);
    // What is not a team role, or not part of the request, is refused by name.
    const bad = await h.call("PUT", W(`/teams/${payments}/members/bo`), "ana", { role: "boss" });
    expect(bad.status).toBe(400);
    expect((bad.body as { error: string }).error).toBe("A team role is member or lead.");
    const extra = await h.call("PUT", W(`/teams/${payments}/members/bo`), "ana", {
      role: "lead",
      admin: true,
    });
    expect(extra.status).toBe(400);
    expect((extra.body as { error: string }).error).toContain(
      '"admin" is not part of this request',
    );
    // A person who is not in the workspace cannot be placed in one of its teams.
    expect(
      (await h.call("PUT", W(`/teams/${payments}/members/zed`), "ana", { role: "member" })).status,
    ).toBe(404);
    expect(
      (await h.call("PUT", W("/teams/nope/members/bo"), "ana", { role: "member" })).status,
    ).toBe(404);
    // The admin makes Bo the lead and Cy a member.
    const lead = await h.call("PUT", W(`/teams/${payments}/members/bo`), "ana", { role: "lead" });
    expect(lead.status).toBe(200);
    expect(lead.body).toMatchObject({
      person: { id: "bo", role: "member", teams: [{ teamId: payments, role: "lead" }] },
      placing: true,
    });
    expect(
      (await h.call("PUT", W(`/teams/${payments}/members/cy`), "ana", { role: "member" })).status,
    ).toBe(200);
  });

  it("lets a lead manage their own team and no other", async () => {
    // Bo leads Payments: Dee joins by his hand.
    expect(
      (await h.call("PUT", W(`/teams/${payments}/members/dee`), "bo", { role: "member" })).status,
    ).toBe(200);
    // The first team of the workspace is not his.
    const general = h.server.orgs.orgs.orgs.find((o) => o.id === "acme")?.teams[0]?.id as string;
    const other = await h.call("PUT", W(`/teams/${general}/members/dee`), "bo", { role: "lead" });
    expect(other.status).toBe(403);
    // A lead does not become an admin of the workspace by leading.
    expect((await h.call("PUT", W("/members/bo"), "bo", { role: "admin" })).status).toBe(403);
    // A member may take themselves out of a team, and nobody else.
    expect((await h.call("DELETE", W(`/teams/${payments}/members/cy`), "dee")).status).toBe(403);
    expect((await h.call("DELETE", W(`/teams/${payments}/members/dee`), "dee")).status).toBe(200);
  });

  it("pages and filters the people, with each team's size and leads", async () => {
    const all = await people("ana");
    expect(all.total).toBe(5);
    expect(all.members).toBe(5);
    expect(all.placing).toBe(true);
    expect(all.canManage).toBe(true);
    expect(all.teams.find((t) => t.id === payments)).toEqual({
      id: payments,
      name: "Payments",
      members: 2,
      leads: [{ id: "bo", name: "bo" }],
    });
    const page = await people("ana", "?limit=2");
    expect(page.people).toHaveLength(2);
    expect(page.next).toBe(2);
    expect((await people("ana", "?limit=2&offset=4")).next).toBeNull();
    expect((await people("ana", `?team=${payments}`)).people.map((p) => p.id).sort()).toEqual([
      "bo",
      "cy",
    ]);
    expect((await people("ana", "?team=none")).people.map((p) => p.id).sort()).toEqual([
      "ana",
      "dee",
      "eve",
    ]);
    expect((await people("ana", "?q=EV")).people.map((p) => p.id)).toEqual(["eve"]);
    // A member reads the list; what they manage is their own teams.
    const asBo = await people("bo");
    expect(asBo.canManage).toBe(false);
    expect(asBo.leads).toEqual([payments]);
    expect((await people("eve")).leads).toEqual([]);
  });

  it("lets the team work in its projects and everyone else read them", async () => {
    // Cy, a member of Payments, starts a session there.
    const cy = await h.join("cy", "Cy", api, "cy-api", "Cy's work");
    expect(cy.errors()).toEqual([]);
    // Eve, in the workspace and not in the team, starts none: the sentence says who can help.
    const eve = await h.join("eve", "Eve", api, "eve-api", "Eve's work");
    expect(eve.errors()).toEqual([
      "You read API: it is the Payments team's. A lead of Payments or an admin of the workspace can add you to the team; then you can start sessions here.",
    ]);
    expect(h.server.store.readLog("session", "eve-api")).toBeNull();
    // She opens Cy's session and watches: an observer cannot steer.
    const watching = await h.join("eve", "Eve", api, "cy-api");
    expect(watching.errors()).toEqual([]);
    watching.send({ type: "directive", input: { text: "do my thing", mode: "steer" } });
    await watching.wait(() => watching.errors().length > 0);
    expect(cy.events().some((e) => e.kind === "directive.accepted" && e.actor === "eve")).toBe(
      false,
    );
    // The lead owns the session he did not start; the admin too.
    const role = (who: string) =>
      h.server.orgs.sessionRole(who, h.server.orgs.project(api) as never, "cy");
    expect(role("bo")).toBe("owner");
    expect(role("ana")).toBe("owner");
    expect(role("eve")).toBe("observer");
    // The project's own route creates no session for a reader either.
    const sub = await h.subscribe("eve", api);
    sub.send({ type: "session.create", sessionId: "eve-second", title: "Second" });
    await sub.wait(() => sub.errors().length > 0);
    expect(sub.errors()[0]).toContain("You read API");
    // In the team nobody was placed in, Eve works as before.
    const main = await h.join("eve", "Eve", "acme-main", "eve-main", "Eve's work");
    expect(main.errors()).toEqual([]);
    // What the page reads of her: every project, with what she may do in each.
    const me = (await h.call("GET", "/api/me", "eve")).body as {
      projects: { projectId: string; role: string }[];
    };
    expect(me.projects.find((p) => p.projectId === api)?.role).toBe("observer");
    expect(me.projects.find((p) => p.projectId === "acme-main")?.role).toBe("contributor");
  });

  it("writes every change of a team or a role to the audit trail", async () => {
    await h.call("PUT", W("/members/eve"), "ana", { role: "admin" });
    await h.call("PUT", W("/members/eve"), "ana", { role: "member" });
    const notes = (await rows()).map((r) => `${r.askedBy[0]?.id}: ${r.note}`);
    expect(notes).toEqual(
      expect.arrayContaining([
        "ana: ana made the workspace",
        "ana: Team Payments added",
        "ana: Project API added",
        "ana: Invitation made for a member, open to anyone with the link",
        "bo: bo joined by invitation",
        "ana: bo made a lead of Payments",
        "ana: cy made a member of Payments",
        "bo: dee made a member of Payments",
        "dee: dee left Payments",
        "ana: eve made an admin of the workspace",
        "ana: eve made a member of the workspace",
      ]),
    );
    // A refused change left no row.
    expect(notes.filter((n) => n.includes("boss") || n.startsWith("zed"))).toEqual([]);
    // A lead reads the rows of the projects they lead, never the workspace's own acts.
    const asBo = (await h.call("GET", "/api/governance/acme/audit?agent=admin", "bo")).body as {
      rows: AuditRow[];
    };
    expect(asBo.rows).toEqual([]);
  });

  it("asks a workspace of three or more with one admin to name a second", async () => {
    expect((await people("ana")).suggestSecondAdmin).toBe(true);
    // The question is the admin's: a member is not asked.
    expect((await people("bo")).suggestSecondAdmin).toBe(false);
    await h.call("PUT", W("/members/cy"), "ana", { role: "admin" });
    const now = await people("ana");
    expect(now.admins).toBe(2);
    expect(now.suggestSecondAdmin).toBe(false);
    // Beta is one person: nothing to ask.
    expect(
      ((await h.call("GET", "/api/workspaces/beta/people", "zed")).body as PeoplePage)
        .suggestSecondAdmin,
    ).toBe(false);
  });
});
