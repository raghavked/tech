/**
 * The documents the directory sync, the ended sign-ins and the lifetime of what waits keep
 * (`scim-head.*`, `scim-users.*`, `scim-groups.*`, `oidc-revocations`, `sso-seen.*`,
 * `lifetime.*`) on two processes over one database: what is changed through one server is
 * honoured by the other once it has read the documents again. Two servers on one pg-mem
 * store, under company sign-in (the stub issuer).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { newDb } from "pg-mem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACKCHANNEL_LOGOUT_PATH, HenosisServer } from "../src/server.js";
import { MirrorStore, type PgPool, PostgresStore } from "../src/store/index.js";
import { STUB_CLIENT_ID, StubIssuer } from "./stubIssuer.js";

type Body = Record<string, unknown>;
const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

describe("two servers on one database", () => {
  const idp = new StubIssuer();
  const roots: string[] = [];
  const servers: HenosisServer[] = [];
  const stores: MirrorStore[] = [];
  const bases: string[] = [];
  const tokens: Record<string, string> = {};
  let scimToken = "";

  const ask = async (
    at: number,
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
    type = "application/json",
  ) => {
    const res = await fetch(`${bases[at]}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": type } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: Body = {};
    try {
      parsed = text ? (JSON.parse(text) as Body) : {};
    } catch {
      parsed = { text };
    }
    return { status: res.status, body: parsed };
  };
  const api = (at: number, method: string, path: string, who: string, body?: unknown) =>
    ask(at, method, path, tokens[who] ?? null, body);
  const scim = (at: number, method: string, path: string, body?: unknown) =>
    ask(at, method, `/scim/v2${path}`, scimToken, body, "application/scim+json");
  const person = async (sub: string, claims: Body = {}) => {
    tokens[sub] = await idp.token({
      sub,
      name: (sub[0] as string).toUpperCase() + sub.slice(1),
      email: `${sub}@acme.test`,
      email_verified: true,
      ...claims,
    });
  };
  const workspacesOf = async (at: number, who: string): Promise<string[]> =>
    ((await api(at, "GET", "/api/workspaces", who)).body.workspaces as { id: string }[]).map(
      (w) => w.id,
    );
  /** What one server wrote is in the database before the other is asked. */
  const stored = async () => {
    for (const s of stores) await s.flush();
  };

  beforeAll(async () => {
    await idp.start();
    const db = newDb();
    const open = () => {
      const { Pool } = db.adapters.createPg();
      return new PostgresStore(new Pool() as unknown as PgPool);
    };
    await open().ensureSchema();
    for (let i = 0; i < 2; i++) {
      const root = mkdtempSync(join(tmpdir(), "henosis-two-"));
      roots.push(root);
      const store = await MirrorStore.open(open());
      stores.push(store);
      const server = new HenosisServer({
        root,
        store,
        model: new ScriptedModel(),
        tools: defaultTools(),
        tenancy: "workspaces",
        auth: { mode: "oidc", issuer: idp.issuer, clientId: STUB_CLIENT_ID },
        keysSecret: "a-test-secret-of-enough-length",
        socketRecheckMs: 60_000,
        // Every request looks for what the other server wrote: no two seconds of an old answer.
        freshForMs: 0,
      });
      servers.push(server);
      bases.push(`http://127.0.0.1:${await server.listen(0)}`);
    }
    for (const sub of ["ada", "jo", "kim", "zed"]) await person(sub);
    expect((await api(0, "POST", "/api/workspaces", "ada", { name: "Acme" })).status).toBe(201);
    expect((await api(0, "POST", "/api/workspaces", "zed", { name: "Zeta" })).status).toBe(201);
    await stored();
  }, 30_000);
  afterAll(async () => {
    for (const s of servers) await s.close();
    await idp.stop();
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  it("a provisioning token made through one server is the other's too, and so is who it pushed", async () => {
    const made = await api(0, "POST", "/api/workspaces/acme/scim/tokens", "ada", { label: "Okta" });
    expect(made.status).toBe(201);
    scimToken = made.body.token as string;
    await stored();
    // The other server never saw the token made: it reads the directory's documents again.
    const pushed = await scim(1, "POST", "/Users", {
      schemas: [USER],
      userName: "jo@acme.test",
      externalId: "jo",
      name: { givenName: "Jo", familyName: "Test" },
      emails: [{ value: "jo@acme.test", type: "work", primary: true }],
      active: true,
    });
    expect(pushed.status).toBe(201);
    await stored();
    // Jo signs in at the first server and is a member there, with no invitation.
    expect(await workspacesOf(0, "jo")).toEqual(["acme"]);
    const list = await scim(0, "GET", "/Users");
    expect((list.body.Resources as Body[]).map((r) => r.userName)).toContain("jo@acme.test");
    // The workspace's own page says the same from both.
    for (const at of [0, 1]) {
      const view = (await api(at, "GET", "/api/workspaces/acme/scim", "ada")).body.directory as {
        tokens: Body[];
      };
      expect(view.tokens).toHaveLength(1);
    }
    // A stranger's token reaches nothing through either.
    for (const at of [0, 1])
      expect((await ask(at, "GET", "/scim/v2/Users", "hscim_wrong")).status).toBe(401);
    for (const at of [0, 1])
      expect((await api(at, "GET", "/api/workspaces/acme/scim", "zed")).status).toBe(404);
  });

  it("a person the directory deactivates through one server is out at the other", async () => {
    await stored();
    expect(await workspacesOf(1, "jo")).toEqual(["acme"]);
    const jo = (
      (await scim(0, "GET", `/Users?filter=${encodeURIComponent('userName eq "jo@acme.test"')}`))
        .body.Resources as Body[]
    )[0]?.id as string;
    const off = await scim(0, "PATCH", `/Users/${jo}`, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    expect(off.status).toBe(200);
    await stored();
    expect(await workspacesOf(1, "jo")).toEqual([]);
    expect((await api(1, "GET", "/api/workspaces/acme/members", "jo")).status).toBe(404);
    const members = (await api(1, "GET", "/api/workspaces/acme/members?limit=200", "ada")).body
      .members as { id: string }[];
    expect(members.map((m) => m.id)).not.toContain("jo");
    // Signing in again at the other server does not bring them back.
    await person("jo");
    expect(await workspacesOf(1, "jo")).toEqual([]);
    // Activated again through the second server, they are back at the first.
    const on = await scim(1, "PATCH", `/Users/${jo}`, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: true } }],
    });
    expect(on.status).toBe(200);
    await stored();
    expect(await workspacesOf(0, "jo")).toEqual(["acme"]);
  });

  it("a sign-in the provider ended at one server is refused by the other", async () => {
    await person("kim", { sid: "session-kim-1" });
    const invite = await api(0, "POST", "/api/workspaces/acme/invites", "ada", { role: "member" });
    expect(
      (await api(0, "POST", `/api/invites/${invite.body.token as string}/accept`, "kim", {}))
        .status,
    ).toBe(200);
    await stored();
    expect((await api(1, "GET", "/api/me", "kim")).status).toBe(200);
    const logout = await fetch(`${bases[0]}${BACKCHANNEL_LOGOUT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        logout_token: await idp.logoutToken({ sub: "kim", sid: "session-kim-1" }),
      }).toString(),
    });
    expect(logout.status).toBe(200);
    await stored();
    // The token is as valid as it was; the other server knows it was ended.
    for (const at of [1, 0]) {
      const refused = await api(at, "GET", "/api/me", "kim");
      expect(refused.status).toBe(401);
      expect(JSON.stringify(refused.body)).toMatch(/sign in again/);
    }
    expect((await api(1, "GET", "/api/workspaces/acme/members", "kim")).status).toBe(401);
    // A sign-in made after it is a new one, at either.
    await new Promise((r) => setTimeout(r, 1100));
    await person("kim", { sid: "session-kim-2" });
    for (const at of [0, 1]) expect((await api(at, "GET", "/api/me", "kim")).status).toBe(200);
  });

  it("a lifetime set through one server is the one the other reads and holds to", async () => {
    await stored();
    const before = await api(1, "GET", "/api/governance/acme/lifetime", "ada");
    expect(before.status).toBe(200);
    const set = await api(0, "PUT", "/api/governance/acme/lifetime", "ada", { hours: 48 });
    expect(set.status).toBe(200);
    await stored();
    // A write at the other server reads the documents again first; so does a moment's wait.
    await api(1, "GET", "/api/workspaces", "ada");
    const after = await api(1, "GET", "/api/governance/acme/lifetime", "ada");
    expect(after.body.lifetime).toEqual({ hours: 48 });
    expect(servers[1]?.lifetime.policy("acme")).toEqual({ hours: 48 });
    // And back: turned off through the second, off at the first.
    expect(
      (await api(1, "PUT", "/api/governance/acme/lifetime", "ada", { on: false })).status,
    ).toBe(200);
    await stored();
    await api(0, "GET", "/api/workspaces", "ada");
    expect((await api(0, "GET", "/api/governance/acme/lifetime", "ada")).body.lifetime).toEqual({
      hours: null,
    });
    // A person outside reads no setting through either.
    for (const at of [0, 1])
      expect((await api(at, "GET", "/api/governance/acme/lifetime", "zed")).status).toBe(404);
  });

  it("the day a person last signed in is known to both", async () => {
    await stored();
    await api(0, "GET", "/api/workspaces", "ada");
    await stored();
    await api(1, "GET", "/api/workspaces", "zed");
    await stored();
    await api(0, "GET", "/api/workspaces", "ada");
    await api(1, "GET", "/api/workspaces", "ada");
    for (const s of servers) {
      expect(s.seen?.has("ada")).toBe(true);
      expect(s.seen?.has("zed")).toBe(true);
    }
  });
});
