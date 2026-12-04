/**
 * A server of workspaces keeps a document per workspace (orgs.ts): the move from the one
 * `orgs`, `users` and `invites` on a folder and on Postgres, what a change writes, what two
 * processes changing two workspaces at once keep, and the one-organisation shape left alone.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newDb } from "pg-mem";
import { afterEach, describe, expect, it } from "vitest";
import { isRegistryDoc, OrgRegistry } from "../src/orgs.js";
import {
  FileStore,
  type LiveStore,
  MirrorStore,
  type PgPool,
  PostgresStore,
} from "../src/store/index.js";

const AT = "2026-01-05T09:00:00.000Z";
const NOW = new Date("2026-02-01T09:00:00.000Z");

/** The three documents as a server of workspaces held them before a document per workspace. */
function oldDocs() {
  const orgs = {
    orgs: [
      {
        id: "acme",
        name: "Acme",
        createdBy: "ana",
        createdAt: AT,
        teams: [
          {
            id: "acme-team",
            name: "General",
            theme: { accent: "#3366ff" },
            projects: [{ id: "acme-main", name: "Main" }],
          },
          { id: "acme-ops", name: "Ops", projects: [{ id: "acme-runbook", name: "Runbook" }] },
        ],
      },
      {
        id: "beta",
        name: "Beta",
        createdBy: "zed",
        createdAt: "2026-01-06T09:00:00.000Z",
        teams: [
          { id: "beta-team", name: "General", projects: [{ id: "beta-main", name: "Main" }] },
        ],
      },
      // An id somebody wrote by hand that no document name could hold.
      { id: "Old Co", name: "Old Co", teams: [{ id: "old-team", name: "Old", projects: [] }] },
    ],
  };
  const users = {
    users: [
      {
        id: "ana",
        name: "Ana",
        email: "ana@acme.test",
        orgs: [{ orgId: "acme", role: "admin" }],
        teams: [{ teamId: "acme-ops", role: "lead" }],
        projects: [],
        agent: { name: "Ana's reviewer", persona: "Reads the diff twice." },
      },
      // In two workspaces: a row in each.
      {
        id: "bo",
        name: "Bo",
        orgs: [
          { orgId: "acme", role: "member" },
          { orgId: "beta", role: "admin" },
        ],
        teams: [
          { teamId: "acme-team", role: "member" },
          { teamId: "beta-team", role: "lead" },
        ],
        projects: [{ projectId: "beta-main", role: "lead" }],
      },
      { id: "zed", name: "Zed", orgs: [{ orgId: "beta", role: "admin" }], teams: [], projects: [] },
      // In no workspace, with an agent of their own.
      { id: "nomad", name: "Nomad", orgs: [], teams: [], projects: [], agent: { name: "Scout" } },
      // A membership that names nothing the server knows is kept, not dropped.
      {
        id: "ghost",
        name: "Ghost",
        orgs: [{ orgId: "gone", role: "member" }],
        teams: [{ teamId: "gone-team", role: "member" }],
        projects: [],
      },
      {
        id: "olga",
        name: "Olga",
        orgs: [{ orgId: "Old Co", role: "admin" }],
        teams: [],
        projects: [],
      },
    ],
  };
  const invites = {
    invites: [
      {
        id: "i1",
        orgId: "acme",
        tokenHash: "a".repeat(64),
        role: "member",
        createdBy: "ana",
        createdAt: AT,
        expiresAt: "2999-01-01T00:00:00.000Z",
        uses: 0,
        revoked: false,
      },
      {
        id: "i2",
        orgId: "beta",
        tokenHash: "b".repeat(64),
        role: "admin",
        email: "new@beta.test",
        createdBy: "zed",
        createdAt: AT,
        expiresAt: "2999-01-01T00:00:00.000Z",
        uses: 1,
        revoked: false,
      },
    ],
    removed: [{ orgId: "acme", userId: "cy", at: "2026-01-20T09:00:00.000Z" }],
  };
  return { orgs, users, invites };
}

/** What a registry holds, in an order that does not depend on how it was read. */
function held(reg: OrgRegistry) {
  const byId = <T extends { id: string }>(xs: T[]) =>
    [...xs].sort((a, b) => (a.id < b.id ? -1 : 1));
  const sorted = <T>(xs: T[]) => [...xs].map((x) => JSON.stringify(x)).sort();
  return {
    orgs: byId(reg.orgs.orgs),
    users: byId([...reg.users.values()]).map((u) => ({
      ...u,
      orgs: sorted(u.orgs),
      teams: sorted(u.teams),
      projects: sorted(u.projects),
    })),
    invites: ["acme", "beta", "Old Co"].map((o) => reg.invitesOf(o, NOW)),
  };
}

const roots: string[] = [];
function folder(docs: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "henosis-split-"));
  roots.push(root);
  for (const [name, json] of Object.entries(docs))
    writeFileSync(join(root, `${name}.json`), JSON.stringify(json, null, 2));
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function memPool(db: ReturnType<typeof newDb>): PgPool {
  const { Pool } = db.adapters.createPg();
  return new Pool() as unknown as PgPool;
}

/** A store that says which documents were written. */
function watched(store: LiveStore): { store: LiveStore; names: string[] } {
  const names: string[] = [];
  const view = Object.create(store) as LiveStore;
  view.writeDoc = (name, json) => {
    names.push(name);
    store.writeDoc(name, json);
  };
  return { store: view, names };
}

describe("a document per workspace", () => {
  it("moves an old folder store on the first start of a server of workspaces, and loses nothing", () => {
    const root = folder(oldDocs());
    const before = new OrgRegistry(new FileStore(root));
    const was = held(before);

    const reg = new OrgRegistry(new FileStore(root));
    reg.tenancy = "workspaces";
    expect(held(reg)).toEqual(was);

    // The store now holds a document per workspace, and the old ones hold nobody.
    const docs = new FileStore(root).listDocs();
    expect(docs).toContain("org.acme");
    expect(docs).toContain("org.beta");
    expect(docs).toContain("invites.acme");
    expect(docs).toContain("invites.beta");
    expect(docs.some((n) => n.startsWith("people.acme."))).toBe(true);
    expect(docs.some((n) => n.startsWith("people.beta."))).toBe(true);
    expect(docs.some((n) => n.startsWith("people-other."))).toBe(true);
    expect(docs.every((n) => isRegistryDoc(n))).toBe(true);
    expect(new FileStore(root).readDoc("orgs")).toEqual({ split: 1, orgs: [] });
    expect(new FileStore(root).readDoc("users")).toEqual({ split: 1, users: [] });
    expect(new FileStore(root).readDoc("invites")).toEqual({ split: 1, invites: [], removed: [] });
    // A workspace's people documents name nobody who is not in it, and say nothing of what
    // a person is elsewhere.
    for (const name of docs.filter((n) => n.startsWith("people.acme."))) {
      const doc = new FileStore(root).readDoc(name) as {
        orgId: string;
        people: { id: string; orgs: { orgId: string }[]; teams: { teamId: string }[] }[];
      };
      expect(doc.orgId).toBe("acme");
      for (const row of doc.people) {
        expect(["ana", "bo"]).toContain(row.id);
        expect(row.orgs.every((m) => m.orgId === "acme")).toBe(true);
        expect(row.teams.every((m) => m.teamId.startsWith("acme-"))).toBe(true);
      }
    }
    // The hand-written id is kept inside its document, under a name a document can have.
    const odd = docs.filter((n) => n.startsWith("org._"));
    expect(odd).toHaveLength(1);
    expect((new FileStore(root).readDoc(odd[0] as string) as { org: { id: string } }).org.id).toBe(
      "Old Co",
    );

    // A second start reads the same, whatever it is told about tenancy (the command beside a
    // server reads the store without saying), and moves nothing again.
    const spy = watched(new FileStore(root));
    const again = new OrgRegistry(spy.store);
    expect(held(again)).toEqual(was);
    again.tenancy = "workspaces";
    expect(spy.names).toEqual([]);
    expect(held(again)).toEqual(was);
    // What the people could do, they still can.
    expect(again.orgRole("bo", "acme")).toBe("member");
    expect(again.orgRole("bo", "beta")).toBe("admin");
    expect(again.leadsTeam("ana", "acme-ops")).toBe(true);
    expect(again.personalAgent("nomad").name).toBe("Scout");
    expect(again.team("acme-team")?.team.theme).toEqual({ accent: "#3366ff" });
  });

  it("moves an old Postgres store the same way, and a second process reads what was moved", async () => {
    const db = newDb();
    const pg = new PostgresStore(memPool(db));
    await pg.ensureSchema();
    for (const [name, json] of Object.entries(oldDocs())) await pg.writeDoc(name, json);
    const first = await MirrorStore.open(pg);
    const was = held(new OrgRegistry(first));

    const reg = new OrgRegistry(first);
    reg.tenancy = "workspaces";
    await first.flush();
    expect(held(reg)).toEqual(was);

    const second = await MirrorStore.open(new PostgresStore(memPool(db)));
    expect(second.readDoc("orgs")).toEqual({ split: 1, orgs: [] });
    expect(second.readDoc("users")).toEqual({ split: 1, users: [] });
    const other = new OrgRegistry(second);
    other.tenancy = "workspaces";
    expect(held(other)).toEqual(was);
    await second.flush();
    await first.close();
    await second.close();
  });

  it("moves again from the start when the first move stopped half way", () => {
    const root = folder(oldDocs());
    const was = held(new OrgRegistry(new FileStore(root)));
    // The process stops before the mark is written: some documents per workspace exist, the
    // old ones are whole.
    const store = new FileStore(root);
    const failing = Object.create(store) as LiveStore;
    failing.writeDoc = (name, json) => {
      if (name === "orgs") throw new Error("stopped");
      store.writeDoc(name, json);
    };
    const half = new OrgRegistry(failing);
    expect(() => {
      half.tenancy = "workspaces";
    }).toThrow("stopped");
    expect(new FileStore(root).listDocs()).toContain("org.acme");
    expect((new FileStore(root).readDoc("users") as { users: unknown[] }).users).toHaveLength(6);

    const reg = new OrgRegistry(new FileStore(root));
    reg.tenancy = "workspaces";
    expect(held(reg)).toEqual(was);
    expect(held(new OrgRegistry(new FileStore(root)))).toEqual(was);
  });

  it("writes one workspace's documents when a member joins and when a team changes", () => {
    const root = folder(oldDocs());
    const spy = watched(new FileStore(root));
    const reg = new OrgRegistry(spy.store);
    reg.tenancy = "workspaces";
    spy.names.length = 0;

    const { token } = reg.createInvite("acme", "ana", { role: "member" }, NOW);
    reg.acceptInvite(token, { userId: "dee", name: "Dee", email: "dee@acme.test" }, NOW);
    expect(spy.names.every((n) => n === "invites.acme" || n.startsWith("people.acme."))).toBe(true);
    expect(spy.names.filter((n) => n.startsWith("people.acme."))).toHaveLength(1);

    spy.names.length = 0;
    const team = reg.createTeam("acme", "Platform");
    reg.createProject("acme", "Gateway", team.id);
    reg.setTeamTheme(team.id, { accent: "#aa3300" });
    reg.renameWorkspace("acme", "Acme Robotics");
    expect(new Set(spy.names)).toEqual(new Set(["org.acme"]));

    spy.names.length = 0;
    reg.setTeamPlace("acme", team.id, "dee", "lead");
    reg.setOrgRole("acme", "dee", "admin");
    expect(spy.names.every((n) => n.startsWith("people.acme."))).toBe(true);

    // A person in two workspaces who changes their own agent: a row in each, and no other.
    spy.names.length = 0;
    reg.setPersonalAgent("bo", { name: "Bo's planner" });
    expect(spy.names.length).toBe(2);
    expect(spy.names.some((n) => n.startsWith("people.acme."))).toBe(true);
    expect(spy.names.some((n) => n.startsWith("people.beta."))).toBe(true);

    // Leaving a workspace takes the row out of its document and leaves the other alone.
    spy.names.length = 0;
    reg.removeMember("acme", "bo", NOW);
    expect(spy.names.every((n) => n === "invites.acme" || n.startsWith("people.acme."))).toBe(true);

    const fresh = new OrgRegistry(new FileStore(root));
    expect(fresh.orgRole("dee", "acme")).toBe("admin");
    expect(fresh.leadsTeam("dee", team.id)).toBe(true);
    expect(fresh.orgRole("bo", "acme")).toBeNull();
    expect(fresh.orgRole("bo", "beta")).toBe("admin");
    expect(fresh.personalAgent("bo").name).toBe("Bo's planner");
    expect(fresh.orgs.orgs.find((o) => o.id === "acme")?.name).toBe("Acme Robotics");
    expect(fresh.project("acme-gateway")?.teamId).toBe(team.id);
    // The removal still stands in the way of the invitation made before it.
    expect(() => fresh.acceptInvite(token, { userId: "bo" }, NOW)).toThrow(
      /no longer in this workspace/,
    );
  });

  it("loses nothing when two processes change two workspaces at once", async () => {
    const db = newDb();
    const pg = new PostgresStore(memPool(db));
    await pg.ensureSchema();
    for (const [name, json] of Object.entries(oldDocs())) await pg.writeDoc(name, json);
    const one = await MirrorStore.open(pg);
    const regOne = new OrgRegistry(one);
    regOne.tenancy = "workspaces";
    await one.flush();
    const two = await MirrorStore.open(new PostgresStore(memPool(db)));
    const regTwo = new OrgRegistry(two);
    regTwo.tenancy = "workspaces";

    // Neither has read the other's change when it writes its own.
    const inviteA = regOne.createInvite("acme", "ana", {}, NOW);
    const inviteB = regTwo.createInvite("beta", "zed", {}, NOW);
    for (let i = 0; i < 20; i++) {
      regOne.acceptInvite(inviteA.token, { userId: `a${i}`, name: `A ${i}` }, NOW);
      regTwo.acceptInvite(inviteB.token, { userId: `b${i}`, name: `B ${i}` }, NOW);
    }
    const teamA = regOne.createTeam("acme", "Platform");
    const teamB = regTwo.createTeam("beta", "Research");
    regOne.setTeamPlace("acme", teamA.id, "a3", "lead");
    regTwo.setTeamPlace("beta", teamB.id, "b7", "lead");
    await Promise.all([one.flush(), two.flush()]);

    const check = (reg: OrgRegistry) => {
      for (let i = 0; i < 20; i++) {
        expect(reg.orgRole(`a${i}`, "acme")).toBe("member");
        expect(reg.orgRole(`b${i}`, "beta")).toBe("member");
        expect(reg.orgRole(`a${i}`, "beta")).toBeNull();
      }
      expect(reg.orgOfTeam(teamA.id)).toBe("acme");
      expect(reg.orgOfTeam(teamB.id)).toBe("beta");
      expect(reg.leadsTeam("a3", teamA.id)).toBe(true);
      expect(reg.leadsTeam("b7", teamB.id)).toBe(true);
      expect(reg.invitesOf("acme", NOW).find((i) => i.id === inviteA.invite.id)?.uses).toBe(20);
      expect(reg.invitesOf("beta", NOW).find((i) => i.id === inviteB.invite.id)?.uses).toBe(20);
      // Everyone who was there before still is.
      expect(reg.orgRole("ana", "acme")).toBe("admin");
      expect(reg.orgRole("zed", "beta")).toBe("admin");
    };
    // A third process that starts now reads both.
    const three = await MirrorStore.open(new PostgresStore(memPool(db)));
    check(new OrgRegistry(three));
    // Each of the two reads what the other changed, and only that: nothing of its own
    // workspace is read again.
    const toOne = await one.refreshDocs();
    expect(toOne.length).toBeGreaterThan(0);
    expect(
      toOne.every((n) => n === "org.beta" || n === "invites.beta" || n.startsWith("people.beta.")),
    ).toBe(true);
    regOne.reload(toOne);
    check(regOne);
    const toTwo = await two.refreshDocs();
    expect(
      toTwo.every((n) => n === "org.acme" || n === "invites.acme" || n.startsWith("people.acme.")),
    ).toBe(true);
    regTwo.reload(toTwo);
    check(regTwo);
    await one.close();
    await two.close();
    await three.close();
  });

  it("starts a new server of workspaces in the new shape", () => {
    const root = folder();
    const reg = new OrgRegistry(new FileStore(root));
    reg.tenancy = "workspaces";
    const org = reg.createWorkspace({ userId: "ana", name: "Ana" }, "Acme", NOW);
    const docs = new FileStore(root).listDocs();
    expect(docs).toContain(`org.${org.id}`);
    expect(docs).not.toContain("users");
    expect(new FileStore(root).readDoc("orgs")).toEqual({ split: 1, orgs: [] });
    const fresh = new OrgRegistry(new FileStore(root));
    expect(fresh.orgRole("ana", org.id)).toBe("admin");
    expect(fresh.orgs.orgs.map((o) => o.id).sort()).toEqual(reg.orgs.orgs.map((o) => o.id).sort());
  });
});

describe("the one-organisation shape", () => {
  it("still reads and writes orgs.json and users.json whole, as an operator edits them", () => {
    const docs = oldDocs();
    const root = folder(docs);
    const reg = new OrgRegistry(new FileStore(root));
    expect(reg.tenancy).toBe("shared");
    reg.setTeamTheme("acme-team", { accent: "#112233" });
    reg.renamePerson("ana", "Ana Lima");
    // No document per workspace is made, and the files hold everyone.
    expect(new FileStore(root).listDocs().sort()).toEqual(["invites", "orgs", "users"]);
    const orgs = JSON.parse(readFileSync(join(root, "orgs.json"), "utf8")) as typeof docs.orgs;
    expect(orgs.orgs.map((o) => o.id)).toEqual(["acme", "beta", "Old Co"]);
    const users = JSON.parse(readFileSync(join(root, "users.json"), "utf8")) as typeof docs.users;
    expect(users.users).toHaveLength(6);
    expect(users.users.find((u) => u.id === "ana")?.name).toBe("Ana Lima");
    // The files stay the pretty ones a person edits.
    expect(readFileSync(join(root, "users.json"), "utf8")).toContain('\n  "users": [\n');

    // An operator adds a person by hand; the registry reads the file again.
    users.users.push({
      id: "eve",
      name: "Eve",
      orgs: [{ orgId: "acme", role: "member" }],
      teams: [],
      projects: [],
    });
    writeFileSync(join(root, "users.json"), JSON.stringify(users, null, 2));
    reg.reload(["users"]);
    expect(reg.orgRole("eve", "acme")).toBe("member");
    reg.reload();
    expect(reg.orgRole("eve", "acme")).toBe("member");
  });
});
