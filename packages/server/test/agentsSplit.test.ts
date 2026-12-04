/**
 * The shared team agents on a server of workspaces are a document per workspace
 * (`agents.<ws>`, orgs.ts): the move from the one `agents` on a folder and on Postgres, a move
 * stopped half way, what a change writes, what two processes changing two workspaces keep,
 * and the one-organisation shape left alone.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/** The documents as a server of workspaces held them with one `agents` for every workspace. */
function oldDocs() {
  return {
    orgs: {
      orgs: [
        {
          id: "acme",
          name: "Acme",
          createdBy: "ana",
          teams: [
            { id: "acme-team", name: "General", projects: [{ id: "acme-main", name: "Main" }] },
          ],
        },
        {
          id: "beta",
          name: "Beta",
          createdBy: "zed",
          teams: [
            { id: "beta-team", name: "General", projects: [{ id: "beta-main", name: "Main" }] },
          ],
        },
      ],
    },
    users: {
      users: [
        {
          id: "ana",
          name: "Ana",
          orgs: [{ orgId: "acme", role: "admin" }],
          teams: [],
          projects: [],
        },
        {
          id: "zed",
          name: "Zed",
          orgs: [{ orgId: "beta", role: "admin" }],
          teams: [],
          projects: [],
        },
      ],
    },
    agents: {
      agents: [
        { id: "reviewer", ownerId: null, orgId: "acme", name: "Reviewer", persona: "Reads twice." },
        { id: "planner", ownerId: null, orgId: "acme", name: "Planner" },
        { id: "reviewer", ownerId: null, orgId: "beta", name: "Beta reviewer" },
        // A person users.json does not know saved an agent of their own: no workspace's.
        { id: "agent:guest", ownerId: "guest", name: "Guest's scout" },
      ],
    },
  };
}

/** What a registry holds of the agents, in an order that does not depend on how it was read. */
function held(reg: OrgRegistry) {
  const names = (orgId: string) =>
    reg
      .sharedAgents(orgId)
      .map((a) => `${a.id}:${a.name}:${a.persona}`)
      .sort();
  return { acme: names("acme"), beta: names("beta"), guest: reg.personalAgent("guest").name };
}

const roots: string[] = [];
function folder(docs: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "henosis-agents-split-"));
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

/** A registry of a server of workspaces on this store. */
function workspaces(store: LiveStore): OrgRegistry {
  const reg = new OrgRegistry(store);
  reg.tenancy = "workspaces";
  return reg;
}

describe("the shared team agents, a document per workspace", () => {
  it("moves the one document on the first start of a server of workspaces, and loses nothing", () => {
    const root = folder(oldDocs());
    const before = new OrgRegistry(new FileStore(root));
    // Read as a server of workspaces reads, without moving anything yet.
    const was = {
      acme: ["planner:Planner:", "reviewer:Reviewer:Reads twice."],
      beta: ["reviewer:Beta reviewer:"],
      guest: "Guest's scout",
    };
    expect(before.personalAgent("guest").name).toBe(was.guest);

    const reg = workspaces(new FileStore(root));
    expect(held(reg)).toEqual(was);
    const docs = new FileStore(root).listDocs();
    expect(docs).toContain("agents.acme");
    expect(docs).toContain("agents.beta");
    expect(docs.filter((n) => n.startsWith("agents")).every(isRegistryDoc)).toBe(true);
    // A workspace's document names its own agents and nobody else's.
    expect(new FileStore(root).readDoc("agents.beta")).toMatchObject({
      orgId: "beta",
      agents: [{ id: "reviewer", name: "Beta reviewer", orgId: "beta", ownerId: null }],
    });
    // What is left of `agents`: the mark, and the row that is no workspace's.
    expect(new FileStore(root).readDoc("agents")).toMatchObject({
      split: 1,
      agents: [{ id: "agent:guest", ownerId: "guest" }],
    });

    // A second start reads the same and moves nothing again, whatever it is told of tenancy.
    const spy = watched(new FileStore(root));
    const again = new OrgRegistry(spy.store);
    expect(again.personalAgent("guest").name).toBe(was.guest);
    again.tenancy = "workspaces";
    expect(spy.names).toEqual([]);
    expect(held(again)).toEqual(was);
  });

  it("moves an old Postgres store the same way, and a second process reads what was moved", async () => {
    const db = newDb();
    const pg = new PostgresStore(memPool(db));
    await pg.ensureSchema();
    for (const [name, json] of Object.entries(oldDocs())) await pg.writeDoc(name, json);
    const first = await MirrorStore.open(pg);
    const reg = workspaces(first);
    await first.flush();

    const second = await MirrorStore.open(new PostgresStore(memPool(db)));
    expect(second.readDoc("agents")).toMatchObject({ split: 1 });
    const other = workspaces(second);
    expect(held(other)).toEqual(held(reg));
    expect(held(other).acme).toHaveLength(2);
    await second.flush();
    await first.close();
    await second.close();
  });

  it("moves again from the start when the first move stopped half way", () => {
    const root = folder(oldDocs());
    const store = new FileStore(root);
    // The process stops before the mark is written: a workspace's document exists and
    // `agents` is whole.
    const failing = Object.create(store) as LiveStore;
    failing.writeDoc = (name, json) => {
      if (name === "agents") throw new Error("stopped");
      store.writeDoc(name, json);
    };
    const half = new OrgRegistry(failing);
    expect(() => {
      half.tenancy = "workspaces";
    }).toThrow("stopped");
    expect(new FileStore(root).listDocs()).toContain("agents.acme");
    expect((new FileStore(root).readDoc("agents") as { agents: unknown[] }).agents).toHaveLength(4);
    // What a workspace's half-written document says is not believed over `agents`.
    new FileStore(root).writeDoc("agents.acme", { orgId: "acme", agents: [] });

    const reg = workspaces(new FileStore(root));
    expect(held(reg).acme).toEqual(["planner:Planner:", "reviewer:Reviewer:Reads twice."]);
    expect(held(workspaces(new FileStore(root)))).toEqual(held(reg));
    expect(new FileStore(root).readDoc("agents")).toMatchObject({ split: 1 });
  });

  it("writes one workspace's document when its agents change, and nothing of another's", () => {
    const root = folder(oldDocs());
    const spy = watched(new FileStore(root));
    const reg = workspaces(spy.store);
    spy.names.length = 0;

    reg.setSharedAgents(
      [
        { id: "reviewer", name: "Reviewer" },
        { id: "tester", name: "Tester" },
      ],
      "acme",
    );
    expect(spy.names).toEqual(["agents.acme"]);
    // Beta's agents are as they were, in memory and in the store.
    expect(held(reg).beta).toEqual(["reviewer:Beta reviewer:"]);

    spy.names.length = 0;
    reg.setPersonalAgent("guest", { name: "Guest's planner" });
    expect(spy.names).toEqual(["agents"]);

    const fresh = workspaces(new FileStore(root));
    expect(held(fresh)).toEqual({
      acme: ["reviewer:Reviewer:", "tester:Tester:"],
      beta: ["reviewer:Beta reviewer:"],
      guest: "Guest's planner",
    });
  });

  it("starts with a mark once a server of workspaces with no agents saves its first", () => {
    const { agents: _none, ...docs } = oldDocs();
    const root = folder(docs);
    const spy = watched(new FileStore(root));
    const reg = workspaces(spy.store);
    expect(spy.names.filter((n) => n.startsWith("agents"))).toEqual([]);
    reg.setSharedAgents([{ id: "reviewer", name: "Reviewer" }], "beta");
    expect(spy.names.filter((n) => n.startsWith("agents"))).toEqual(["agents", "agents.beta"]);
    expect(new FileStore(root).readDoc("agents")).toEqual({ split: 1, agents: [] });
    expect(held(workspaces(new FileStore(root))).beta).toEqual(["reviewer:Reviewer:"]);
  });

  it("keeps both when two processes change the agents of two workspaces at once", async () => {
    const db = newDb();
    const pg = new PostgresStore(memPool(db));
    await pg.ensureSchema();
    for (const [name, json] of Object.entries(oldDocs())) await pg.writeDoc(name, json);
    const one = await MirrorStore.open(pg);
    const a = workspaces(one);
    await one.flush();
    const two = await MirrorStore.open(new PostgresStore(memPool(db)));
    const b = workspaces(two);

    // Neither has seen the other's change when it writes its own.
    a.setSharedAgents([{ id: "writer", name: "Acme writer" }], "acme");
    b.setSharedAgents([{ id: "writer", name: "Beta writer" }], "beta");
    await one.flush();
    await two.flush();

    // Each reads what the other wrote: the names of the documents that changed, no more.
    const forA = await one.refreshDocs();
    expect(forA).toEqual(["agents.beta"]);
    a.reload(forA);
    const forB = await two.refreshDocs();
    expect(forB).toEqual(["agents.acme"]);
    b.reload(forB);
    const want = {
      acme: ["writer:Acme writer:"],
      beta: ["writer:Beta writer:"],
      guest: "Guest's scout",
    };
    expect(held(a)).toEqual(want);
    expect(held(b)).toEqual(want);

    const third = await MirrorStore.open(new PostgresStore(memPool(db)));
    expect(held(workspaces(third))).toEqual(want);
    await one.close();
    await two.close();
    await third.close();
  });

  it("leaves one organisation's `agents` whole", () => {
    const docs = oldDocs();
    const root = folder({
      ...docs,
      agents: { agents: [{ id: "reviewer", ownerId: null, name: "Reviewer" }] },
    });
    const spy = watched(new FileStore(root));
    const reg = new OrgRegistry(spy.store);
    reg.tenancy = "shared";
    reg.setSharedAgents([
      { id: "reviewer", name: "Reviewer" },
      { id: "tester", name: "Tester" },
    ]);
    expect(spy.names).toEqual(["agents"]);
    expect(new FileStore(root).listDocs().filter((n) => n.startsWith("agents."))).toEqual([]);
    const doc = new FileStore(root).readDoc("agents") as { split?: unknown; agents: unknown[] };
    expect(doc.split).toBeUndefined();
    expect(doc.agents).toHaveLength(2);
    expect(new OrgRegistry(new FileStore(root)).sharedAgents().map((a) => a.id)).toEqual([
      "reviewer",
      "tester",
    ]);
  });
});
