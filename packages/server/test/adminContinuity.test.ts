/**
 * A workspace keeps a way back (adminGrants.ts, teamsApi.ts): whoever runs the server can
 * make a person its admin beside a running server, and an admin can take over the private
 * sessions of a person who was removed. Ana is Acme's only admin; Bo and Cy are members; Zed
 * is in another workspace.
 */
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyAdminGrants, queueAdminGrant } from "../src/adminGrants.js";
import type { AuditRow } from "../src/audit.js";
import type { Notification } from "../src/notify.js";
import { OrgRegistry } from "../src/orgs.js";
import { FileStore } from "../src/store/index.js";
import { type Orphan, orphansOf } from "../src/teamsApi.js";
import { type Harness, harness, pause } from "./harness.js";

const P = "acme-main";
const W = (rest = "") => `/api/workspaces/acme${rest}`;

describe("an admin for a workspace whose only admin is gone", () => {
  let h: Harness;
  const adminRows = async (user: string) =>
    (
      (await h.call("GET", "/api/governance/acme/audit?agent=admin&limit=200", user)).body as {
        rows: AuditRow[];
      }
    ).rows;
  /** The command's own view of the store: a second handle on the same folder, never the server's. */
  const beside = () => {
    const store = new FileStore(h.root);
    const orgs = new OrgRegistry(store);
    orgs.tenancy = "workspaces";
    return { store, orgs };
  };

  beforeAll(async () => {
    h = await harness(new ScriptedModel());
    await h.workspace("Acme", "ana", ["bo", "cy"]);
    await h.workspace("Beta", "zed");
    // Bo has an address, as a signed-in person does.
    const users = h.server.store.readDoc("users") as { users: { id: string; email?: string }[] };
    for (const u of users.users) if (u.id === "bo") u.email = "bo@acme.test";
    h.server.store.writeDoc("users", users);
    h.server.orgs.reload();
  });
  afterAll(async () => {
    await h.close();
  });

  it("has no way back from inside: the last admin stays, and a member manages nothing", async () => {
    const leave = await h.call("DELETE", W("/members/ana"), "ana");
    expect(leave.status).toBe(409);
    expect((leave.body as { error: string }).error).toBe("A workspace keeps at least one admin.");
    expect((await h.call("PUT", W("/members/bo"), "bo", { role: "admin" })).status).toBe(403);
  });

  it("refuses the command for a workspace or a person that is not there, in words", () => {
    const { store, orgs } = beside();
    expect(() => queueAdminGrant(store, orgs, "nowhere", "bo")).toThrow(
      /There is no workspace with the id nowhere\./,
    );
    expect(() => queueAdminGrant(store, orgs, "acme", "nobody@acme.test")).toThrow(
      "Nobody here has the id or the address nobody@acme.test. The person signs in once first.",
    );
    // Somebody who already is an admin: nothing is written.
    expect(queueAdminGrant(store, orgs, "acme", "ana")).toMatchObject({ already: true });
    expect(store.readDoc("admin-grants")).toBeNull();
  });

  it("makes the person an admin beside the running server, audited and said to the admins", async () => {
    const { store, orgs } = beside();
    // By address, in any case, as whoever runs the server knows the person.
    const made = queueAdminGrant(store, orgs, "acme", "BO@acme.test");
    expect(made).toMatchObject({ orgId: "acme", userId: "bo", already: false });
    // The command wrote one document of its own, and nothing of the people or the workspaces.
    expect(store.readDoc("admin-grants")).toMatchObject({
      grants: [{ orgId: "acme", userId: "bo" }],
    });
    expect(h.server.orgs.isOrgAdmin("bo", "acme")).toBe(false);
    // The server takes it in on a request, within a couple of seconds.
    await pause(2100);
    expect((await h.call("GET", "/api/me", "cy")).status).toBe(200);
    expect(h.server.orgs.isOrgAdmin("bo", "acme")).toBe(true);
    expect(store.readDoc("admin-grants")).toEqual({ grants: [] });
    // Bo manages the workspace now.
    expect((await h.call("PUT", W("/members/cy"), "bo", { role: "admin" })).status).toBe(200);
    const row = (await adminRows("bo")).find((r) => r.outcome === "admin granted");
    expect(row).toMatchObject({
      agent: "Operator",
      askedBy: [],
      note: "bo made an admin by whoever runs the server (henosis workspace admin)",
    });
    // The admin there was and the person are told; nobody else.
    const told = (u: string) =>
      (h.server.notifier.list(u) as Notification[]).filter((n) => n.tag.startsWith("admin-grant:"));
    expect(told("ana").map((n) => n.title)).toEqual([
      "Whoever runs the server made bo an admin of the workspace.",
    ]);
    expect(told("bo").map((n) => n.title)).toEqual([
      "Whoever runs the server made you an admin of the workspace.",
    ]);
    expect(told("zed")).toEqual([]);
    // A second look applies nothing twice.
    expect(
      applyAdminGrants({
        store: h.server.store,
        orgs: h.server.orgs,
        governance: h.server.governance,
        notify: () => {},
      }),
    ).toBe(0);
  });

  it("applies a grant left while no server ran when the server starts, and drops one for nobody", async () => {
    const { store, orgs } = beside();
    queueAdminGrant(store, orgs, "beta", "cy");
    store.writeDoc("admin-grants", {
      grants: [
        ...(store.readDoc("admin-grants") as { grants: unknown[] }).grants,
        { orgId: "gone", userId: "cy", at: Date.now() },
      ],
    });
    const lines: string[] = [];
    expect(
      applyAdminGrants({
        store: h.server.store,
        orgs: h.server.orgs,
        governance: h.server.governance,
        notify: () => {},
        log: (l) => lines.push(l),
      }),
    ).toBe(1);
    // Cy was not in Beta: the grant brings her in as its admin, which is what was asked.
    expect(h.server.orgs.isOrgAdmin("cy", "beta")).toBe(true);
    expect(lines.join("\n")).toContain("admin grant for cy in gone not applied");
    expect(h.server.store.readDoc("admin-grants")).toEqual({ grants: [] });
  });
});

describe("a leaver's private sessions", () => {
  let h: Harness;
  const privacy = (user: string, session: string, body?: unknown) =>
    h.call(body ? "PUT" : "GET", `/api/projects/${P}/sessions/${session}/privacy`, user, body);
  const orphans = async (user: string) => h.call("GET", W("/orphans"), user);

  beforeAll(async () => {
    h = await harness(new ScriptedModel());
    await h.workspace("Acme", "ana", ["bo", "cy", "dee"]);
    await h.workspace("Beta", "zed");
    await h.call("PUT", W("/members/dee"), "ana", { role: "admin" });
    // Cy and Bo each keep a private session; Cy shares hers with Bo.
    for (const [who, session] of [
      ["cy", "cy-salary"],
      ["bo", "bo-notes"],
    ] as const) {
      expect((await privacy(who, session, { private: true })).status).toBe(200);
      const s = await h.join(who, who, P, session, `${who}'s private work`);
      expect(s.errors()).toEqual([]);
      s.ws.close();
    }
    expect((await privacy("cy", "cy-salary", { private: true, shared: ["bo"] })).status).toBe(200);
  });
  afterAll(async () => {
    await h.close();
  });

  it("is nobody's to take while its owner is in the workspace", async () => {
    expect(((await orphans("ana")).body as { orphans: Orphan[] }).orphans).toEqual([]);
    const take = await h.call("POST", W("/orphans/cy-salary/take"), "ana", {});
    expect(take.status).toBe(404);
    expect((take.body as { error: string }).error).toBe("That session does not exist.");
    // The admin still reads nothing of it.
    expect((await h.call("GET", `/api/projects/${P}/sessions/cy-salary/work`, "ana")).status).toBe(
      404,
    );
  });

  it("lists it to an admin once its owner was removed, and to nobody else", async () => {
    expect((await h.call("DELETE", W("/members/cy"), "ana")).status).toBe(200);
    const list = ((await orphans("ana")).body as { orphans: Orphan[] }).orphans;
    expect(list).toMatchObject([
      { sessionId: "cy-salary", projectId: P, projectName: "Main", ownerId: "cy", shared: 1 },
    ]);
    // Never its title: the list names the session, its project and whose it was.
    expect(JSON.stringify(list)).not.toContain("private work");
    // A member is refused; a person outside is told the workspace does not exist; nobody
    // without a name is answered at all.
    expect((await orphans("bo")).status).toBe(403);
    expect((await h.call("POST", W("/orphans/cy-salary/take"), "bo", {})).status).toBe(403);
    expect((await orphans("zed")).status).toBe(404);
    expect((await h.call("POST", W("/orphans/cy-salary/take"), "zed", {})).status).toBe(404);
    expect((await orphans(null as never)).status).toBe(401);
    // The removed person herself is outside now.
    expect((await orphans("cy")).status).toBe(404);
  });

  it("is taken over by an admin: theirs to read and share, audited, and said to the other admins", async () => {
    const take = await h.call("POST", W("/orphans/cy-salary/take"), "ana", {});
    expect(take.status).toBe(200);
    expect(take.body).toMatchObject({ taken: { sessionId: "cy-salary" }, orphans: [] });
    expect(h.server.privacy.record("cy-salary")).toMatchObject({
      ownerId: "ana",
      shared: ["bo"],
      takenFrom: { userId: "cy" },
    });
    // Ana reads it; Bo, with whom it was shared, still does; Dee, another admin, does not.
    expect((await privacy("ana", "cy-salary")).status).toBe(200);
    expect((await privacy("bo", "cy-salary")).status).toBe(200);
    expect((await privacy("dee", "cy-salary")).status).toBe(404);
    // What was taken survives a restart of the document.
    h.server.privacy.reload();
    expect(h.server.privacy.record("cy-salary")?.takenFrom?.userId).toBe("cy");
    const rows = (
      (await h.call("GET", "/api/governance/acme/audit?agent=admin&limit=200", "dee")).body as {
        rows: AuditRow[];
      }
    ).rows;
    expect(rows.find((r) => r.outcome === "session taken over")).toMatchObject({
      askedBy: [{ id: "ana" }],
      sessionId: "cy-salary",
      projectId: P,
      note: "ana took over a private session of cy, who is no longer in the workspace",
    });
    // The other admin is told; the one who did it and the members are not.
    const told = (u: string) =>
      (h.server.notifier.list(u) as Notification[]).filter((n) => n.tag.startsWith("takeover:"));
    expect(told("dee").map((n) => n.title)).toEqual(["ana took over a private session of cy."]);
    expect(told("ana")).toEqual([]);
    expect(told("bo")).toEqual([]);
    // On a one-organisation server a person its files do not name still works there on
    // trust, so nobody's session is called orphaned and none can be taken.
    h.server.orgs.tenancy = "shared";
    expect(
      orphansOf({ orgs: h.server.orgs, privacy: h.server.privacy, nameOf: (id) => id }, "acme"),
    ).toEqual([]);
    h.server.orgs.tenancy = "workspaces";
    // Bo's own private session was never anybody's to take: he is still here.
    expect((await h.call("POST", W("/orphans/bo-notes/take"), "ana", {})).status).toBe(404);
    expect(h.server.privacy.record("bo-notes")?.ownerId).toBe("bo");
  });
});
