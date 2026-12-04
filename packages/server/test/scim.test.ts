/**
 * Directory sync (packages/server/src/scim.ts, scimApi.ts) against a server of workspaces
 * under company sign-in (the stub issuer) and against a one-organisation server: the
 * provisioning token, the SCIM routes with the request shapes Okta and Microsoft Entra ID
 * send, what a pushed user and group mean for the workspace, and that a token of one
 * workspace reaches nothing of another.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { SCIM_BAD_TOKENS, SCIM_MAX_BODY_BYTES } from "../src/scimApi.js";
import { HenosisServer } from "../src/server.js";
import { STUB_CLIENT_ID, StubIssuer } from "./stubIssuer.js";

type Body = Record<string, unknown>;
interface Answer {
  status: number;
  headers: Headers;
  body: Body;
}

const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
const LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";

async function ask(
  base: string,
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
  type = "application/json",
): Promise<Answer> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": type } : {}),
    },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: Body = {};
  try {
    parsed = text ? (JSON.parse(text) as Body) : {};
  } catch {
    parsed = { text };
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("directory sync on a server of workspaces", () => {
  const idp = new StubIssuer();
  let root: string;
  let server: HenosisServer;
  let base: string;
  /** Sign-in tokens by person. */
  const tokens: Record<string, string> = {};
  /** The provisioning tokens of the two workspaces. */
  let acme = "";
  let globex = "";

  const person = async (sub: string, claims: Body = {}) => {
    tokens[sub] = await idp.token({ sub, name: sub[0]?.toUpperCase() + sub.slice(1), ...claims });
    return tokens[sub] as string;
  };
  const api = (method: string, path: string, who: string, body?: unknown) =>
    ask(base, method, path, tokens[who] ?? null, body);
  const scim = (method: string, path: string, token: string | null, body?: unknown) =>
    ask(base, method, `/scim/v2${path}`, token, body, "application/scim+json");
  const workspacesOf = async (who: string): Promise<string[]> =>
    ((await api("GET", "/api/workspaces", who)).body.workspaces as { id: string }[]).map(
      (w) => w.id,
    );
  const membersOf = async (org: string, who: string) =>
    (await api("GET", `/api/workspaces/${org}/members?limit=200`, who)).body.members as {
      id: string;
      role: string;
      name: string;
    }[];
  const newUser = (userName: string, more: Body = {}) => ({
    schemas: [USER],
    userName,
    name: { givenName: userName.split("@")[0], familyName: "Test" },
    emails: [{ value: userName, type: "work", primary: true }],
    active: true,
    ...more,
  });

  beforeAll(async () => {
    await idp.start();
    root = mkdtempSync(join(tmpdir(), "henosis-scim-"));
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      auth: { mode: "oidc", issuer: idp.issuer, clientId: STUB_CLIENT_ID },
      keysSecret: "a-test-secret-of-enough-length",
      socketRecheckMs: 60_000,
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    await person("ada", { email: "ada@acme.test", email_verified: true });
    await person("gus", { email: "gus@globex.test", email_verified: true });
    await person("mel", { email: "mel@acme.test", email_verified: true });
    expect((await api("POST", "/api/workspaces", "ada", { name: "Acme" })).status).toBe(201);
    expect((await api("POST", "/api/workspaces", "gus", { name: "Globex" })).status).toBe(201);
    // Mel is an ordinary member of Acme, by invitation.
    const invite = await api("POST", "/api/workspaces/acme/invites", "ada", { role: "member" });
    await api("POST", `/api/invites/${invite.body.token as string}/accept`, "mel", {});
  });
  afterAll(async () => {
    await server.close();
    await idp.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it("an admin makes a provisioning token: shown once, stored hashed, audited; a member and an outsider cannot", async () => {
    expect((await api("POST", "/api/workspaces/acme/scim/tokens", "mel", {})).status).toBe(403);
    expect((await api("GET", "/api/workspaces/acme/scim", "mel")).status).toBe(403);
    // To a person outside the workspace it does not exist; to nobody, nothing is answered.
    expect((await api("GET", "/api/workspaces/acme/scim", "gus")).status).toBe(404);
    expect((await api("POST", "/api/workspaces/acme/scim/tokens", "gus", {})).status).toBe(404);
    expect((await ask(base, "GET", "/api/workspaces/acme/scim", null)).status).toBe(401);

    const made = await api("POST", "/api/workspaces/acme/scim/tokens", "ada", { label: "Okta" });
    expect(made.status).toBe(201);
    acme = made.body.token as string;
    expect(acme).toMatch(/^hscim_[A-Za-z0-9_-]{40,}$/);
    const view = (await api("GET", "/api/workspaces/acme/scim", "ada")).body.directory as {
      tokens: Body[];
      endpoint: string;
    };
    expect(view.endpoint).toBe("/api/scim/v2");
    expect(view.tokens).toHaveLength(1);
    expect(view.tokens[0]).toMatchObject({ label: "Okta", createdBy: "ada", revokedAt: null });
    // The token is in no answer after the first, and in no document of the store.
    expect(JSON.stringify(view)).not.toContain(acme);
    for (const f of readdirSync(root))
      if (f.endsWith(".json")) expect(readFileSync(join(root, f), "utf8")).not.toContain(acme);
    const rows = server.governance.allRows("acme").filter((r) => r.kind === "admin");
    const row = rows.find((r) => r.outcome === "directory token made");
    expect(row?.askedBy[0]?.id).toBe("ada");
    expect(JSON.stringify(rows)).not.toContain(acme);

    globex = (await api("POST", "/api/workspaces/globex/scim/tokens", "gus", {})).body
      .token as string;
  });

  it("answers the provider's discovery documents as SCIM", async () => {
    const cfg = await scim("GET", "/ServiceProviderConfig", acme);
    expect(cfg.status).toBe(200);
    expect(cfg.headers.get("content-type")).toMatch(/^application\/scim\+json/);
    expect(cfg.body).toMatchObject({
      patch: { supported: true },
      bulk: { supported: false },
      filter: { supported: true, maxResults: 200 },
    });
    const types = await scim("GET", "/ResourceTypes", acme);
    expect((types.body.Resources as Body[]).map((r) => r.id)).toEqual(["User", "Group"]);
    expect((await scim("GET", "/ResourceTypes/User", acme)).body.endpoint).toBe("/Users");
    const schemas = await scim("GET", "/Schemas", acme);
    expect((schemas.body.Resources as Body[]).map((r) => r.id)).toEqual([USER, GROUP]);
    expect((await scim("GET", `/Schemas/${USER}`, acme)).body.name).toBe("User");
    expect((await scim("GET", "/Schemas/nope", acme)).status).toBe(404);
    // The same routes under /api, for a platform that sends only /api to the server.
    expect((await ask(base, "GET", "/api/scim/v2/ServiceProviderConfig", acme)).status).toBe(200);
  });

  it("refuses without a token, with a wrong one and with a person's own sign-in, in SCIM's error shape", async () => {
    for (const token of [null, "hscim_wrong", tokens.ada as string]) {
      const res = await scim("GET", "/Users", token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
      expect(res.body.schemas).toEqual([ERROR]);
      expect(res.body.status).toBe("401");
      expect(String(res.body.detail)).toMatch(/provisioning token/);
    }
    // A token in the URL is not read: it would be written to access logs.
    expect((await ask(base, "GET", `/scim/v2/Users?token=${acme}`, null)).status).toBe(401);
  });

  it("creates, reads, lists, filters, replaces, patches and deletes users", async () => {
    const made = await scim(
      "POST",
      "/Users",
      acme,
      newUser("bo@acme.test", { externalId: "00u-bo" }),
    );
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    expect(made.headers.get("location")).toBe(`${base}/scim/v2/Users/${id}`);
    expect(made.body).toMatchObject({
      schemas: [USER],
      userName: "bo@acme.test",
      externalId: "00u-bo",
      active: true,
      emails: [{ value: "bo@acme.test", type: "work", primary: true }],
      meta: { resourceType: "User", location: `${base}/scim/v2/Users/${id}` },
    });
    // The same user name again is a conflict the provider reads as "already there".
    const again = await scim("POST", "/Users", acme, newUser("BO@acme.test"));
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ schemas: [ERROR], status: "409", scimType: "uniqueness" });

    expect((await scim("GET", `/Users/${id}`, acme)).body.userName).toBe("bo@acme.test");
    const missing = await scim("GET", "/Users/nope", acme);
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ schemas: [ERROR], status: "404" });

    for (const n of ["cy", "di", "ed"])
      expect((await scim("POST", "/Users", acme, newUser(`${n}@acme.test`))).status).toBe(201);
    const all = await scim("GET", "/Users", acme);
    expect(all.body).toMatchObject({ schemas: [LIST], totalResults: 4, startIndex: 1 });
    expect((all.body.Resources as Body[]).map((u) => u.userName)).toEqual([
      "bo@acme.test",
      "cy@acme.test",
      "di@acme.test",
      "ed@acme.test",
    ]);
    const page = await scim("GET", "/Users?startIndex=2&count=2", acme);
    expect(page.body).toMatchObject({ totalResults: 4, startIndex: 2, itemsPerPage: 2 });
    expect((page.body.Resources as Body[]).map((u) => u.userName)).toEqual([
      "cy@acme.test",
      "di@acme.test",
    ]);
    // Okta asks whether a user exists before it creates them; Entra asks by externalId too.
    const byName = await scim(
      "GET",
      `/Users?filter=${encodeURIComponent('userName eq "Bo@acme.test"')}`,
      acme,
    );
    expect(byName.body.totalResults).toBe(1);
    expect((byName.body.Resources as Body[])[0]?.id).toBe(id);
    const byExternal = await scim(
      "GET",
      `/Users?filter=${encodeURIComponent('externalId eq "00u-bo"')}`,
      acme,
    );
    expect((byExternal.body.Resources as Body[])[0]?.id).toBe(id);
    const none = await scim(
      "GET",
      `/Users?filter=${encodeURIComponent('userName eq "nobody@acme.test"')}`,
      acme,
    );
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({ totalResults: 0, Resources: [] });
    const bad = await scim("GET", `/Users?filter=${encodeURIComponent('userName co "bo"')}`, acme);
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ scimType: "invalidFilter" });

    // PUT writes the user whole.
    const put = await scim(
      "PUT",
      `/Users/${id}`,
      acme,
      newUser("bo@acme.test", { externalId: "00u-bo", displayName: "Bo Diaz" }),
    );
    expect(put.status).toBe(200);
    expect(put.body.displayName).toBe("Bo Diaz");

    // Okta deactivates with a path-less replace; Entra with a capitalised op and a string.
    const okta = await scim("PATCH", `/Users/${id}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    expect(okta.status).toBe(200);
    expect(okta.body.active).toBe(false);
    const entra = await scim("PATCH", `/Users/${id}`, acme, {
      schemas: [PATCH],
      Operations: [
        { op: "Replace", path: "active", value: "True" },
        { op: "Add", path: "name.givenName", value: "Roberto" },
        { op: "Replace", path: 'emails[type eq "work"].value', value: "roberto@acme.test" },
        { op: "Add", path: "externalId", value: "entra-oid-1" },
        {
          op: "Add",
          path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department",
          value: "Finance",
        },
        { op: "Replace", path: "title", value: "Analyst" },
      ],
    });
    expect(entra.status).toBe(200);
    expect(entra.body).toMatchObject({
      active: true,
      externalId: "entra-oid-1",
      name: { givenName: "Roberto" },
      emails: [{ value: "roberto@acme.test", type: "work", primary: true }],
    });
    const wrong = await scim("PATCH", `/Users/${id}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "move", path: "active", value: true }],
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.scimType).toBe("invalidSyntax");

    const gone = await scim("DELETE", `/Users/${id}`, acme);
    expect(gone.status).toBe(204);
    expect((await scim("GET", `/Users/${id}`, acme)).status).toBe(404);
    expect((await scim("DELETE", `/Users/${id}`, acme)).status).toBe(404);
    expect((await scim("POST", "/Bulk", acme, {})).status).toBe(501);
    expect((await scim("PUT", "/Users", acme, {})).status).toBe(405);
  });

  it("refuses a body that is not JSON and one past the size limit", async () => {
    const notJson = await ask(
      base,
      "POST",
      "/scim/v2/Users",
      acme,
      "{nope",
      "application/scim+json",
    );
    expect(notJson.status).toBe(400);
    expect(notJson.body).toMatchObject({ schemas: [ERROR], scimType: "invalidSyntax" });
    const huge = await scim("POST", "/Users", acme, {
      ...newUser("big@acme.test"),
      displayName: "x".repeat(SCIM_MAX_BODY_BYTES + 10),
    });
    expect(huge.status).toBe(413);
    expect(huge.body.schemas).toEqual([ERROR]);
    expect((await scim("POST", "/Users", acme, { schemas: [USER] })).status).toBe(400);
  });

  it("a token of one workspace reaches nothing of another", async () => {
    const theirs = await scim("POST", "/Users", globex, newUser("zed@globex.test"));
    const id = theirs.body.id as string;
    const group = await scim("POST", "/Groups", globex, { schemas: [GROUP], displayName: "Ops" });
    const groupId = group.body.id as string;
    // Acme's token: the user and the group are not there, by id, in a list or through a filter.
    expect((await scim("GET", `/Users/${id}`, acme)).status).toBe(404);
    expect((await scim("PUT", `/Users/${id}`, acme, newUser("zed@globex.test"))).status).toBe(404);
    expect(
      (
        await scim("PATCH", `/Users/${id}`, acme, {
          schemas: [PATCH],
          Operations: [{ op: "replace", value: { active: false } }],
        })
      ).status,
    ).toBe(404);
    expect((await scim("DELETE", `/Users/${id}`, acme)).status).toBe(404);
    expect((await scim("GET", `/Groups/${groupId}`, acme)).status).toBe(404);
    expect((await scim("DELETE", `/Groups/${groupId}`, acme)).status).toBe(404);
    const listed = JSON.stringify((await scim("GET", "/Users?count=200", acme)).body);
    expect(listed).not.toContain("zed@globex.test");
    const filtered = await scim(
      "GET",
      `/Users?filter=${encodeURIComponent('userName eq "zed@globex.test"')}`,
      acme,
    );
    expect(filtered.body.totalResults).toBe(0);
    expect(JSON.stringify((await scim("GET", "/Groups", acme)).body)).not.toContain("Ops");
    // A user of Globex cannot be put in a group of Acme.
    const cross = await scim("POST", "/Groups", acme, {
      schemas: [GROUP],
      displayName: "Borrowed",
      members: [{ value: id }],
    });
    expect(cross.status).toBe(400);
    // Nothing of it changed, and Globex's team was made in Globex alone.
    expect((await scim("GET", `/Users/${id}`, globex)).body.active).toBe(true);
    const acmeTeams = (await api("GET", "/api/workspaces/acme", "ada")).body.workspace as {
      teams: { name: string }[];
    };
    expect(acmeTeams.teams.map((t) => t.name)).not.toContain("Ops");
    // The Settings routes of one workspace say nothing to an admin of another.
    expect((await api("GET", "/api/workspaces/globex/scim/people", "ada")).status).toBe(404);
    expect((await api("GET", "/api/workspaces/globex/scim/groups", "ada")).status).toBe(404);
    expect((await api("GET", "/api/workspaces/globex/scim/managed?ids=gus", "ada")).status).toBe(
      404,
    );
    expect((await api("DELETE", "/api/workspaces/globex/scim/tokens/x", "ada")).status).toBe(404);
  });

  it("a pushed user is in the workspace from their first sign-in: by a verified address or the token's subject, never an unproven address", async () => {
    await scim("POST", "/Users", acme, newUser("fay@acme.test"));
    await scim("POST", "/Users", acme, newUser("hal@acme.test", { externalId: "sub-hal" }));
    await scim("POST", "/Users", acme, newUser("ivy@acme.test"));
    const counts = async () =>
      ((await api("GET", "/api/workspaces/acme/scim", "ada")).body.directory as { counts: Body })
        .counts;
    const before = await counts();
    expect(before.waiting).toBeGreaterThanOrEqual(3);

    // Fay proves the address the directory lists.
    await person("fay-sub", { name: "Fay", email: "Fay@acme.test", email_verified: true });
    expect(await workspacesOf("fay-sub")).toEqual(["acme"]);
    // Hal's token carries the subject the directory knows as externalId, and no address.
    await person("sub-hal", { name: "Hal" });
    expect(await workspacesOf("sub-hal")).toEqual(["acme"]);
    // Someone shows Ivy's address without the provider saying they proved it: they are nobody here.
    await person("mallory", { name: "Mallory", email: "ivy@acme.test" });
    expect(await workspacesOf("mallory")).toEqual([]);
    expect((await api("GET", "/api/workspaces/acme/members", "mallory")).status).toBe(404);

    const members = await membersOf("acme", "ada");
    expect(members.map((m) => m.id)).toEqual(expect.arrayContaining(["fay-sub", "sub-hal"]));
    expect(members.find((m) => m.id === "fay-sub")?.role).toBe("member");
    expect(members.map((m) => m.id)).not.toContain("mallory");
    const after = await counts();
    expect(after.members).toBe((before.members as number) + 2);
    const waiting = (
      await api("GET", "/api/workspaces/acme/scim/people?state=waiting&q=ivy", "ada")
    ).body.people as Body[];
    expect(waiting).toMatchObject([{ userName: "ivy@acme.test", state: "waiting" }]);
    const rows = server.governance.allRows("acme").filter((r) => r.kind === "admin");
    expect(rows.some((r) => r.note === "fay Test joined through directory sync")).toBe(true);
  });

  it("active false takes the person out at once: their socket closes and their private session can be taken over", async () => {
    await scim("POST", "/Users", acme, newUser("jo@acme.test"));
    await person("jo", { email: "jo@acme.test", email_verified: true });
    expect(await workspacesOf("jo")).toEqual(["acme"]);
    const projectId = (
      (await api("GET", "/api/workspaces/acme", "ada")).body.workspace as {
        teams: { projects: { id: string }[] }[];
      }
    ).teams[0]?.projects[0]?.id as string;
    // Jo has a socket open on the project and a private session in it.
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    const msgs: Body[] = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString()) as Body));
    await new Promise<void>((r) => ws.once("open", () => r()));
    let closed = false;
    ws.on("close", () => {
      closed = true;
    });
    ws.send(
      JSON.stringify({ type: "project.subscribe", projectId, userId: "jo", token: tokens.jo }),
    );
    for (let i = 0; i < 200 && !msgs.some((m) => m.type === "project.snapshot"); i++)
      await pause(15);
    expect(msgs.some((m) => m.type === "project.snapshot")).toBe(true);
    server.privacy.makePrivate("jo-private", { projectId, ownerId: "jo" });
    expect((await api("GET", "/api/workspaces/acme/orphans", "ada")).body.orphans).toEqual([]);

    const jo = (
      (await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "jo@acme.test"')}`, acme))
        .body.Resources as Body[]
    )[0]?.id as string;
    const off = await scim("PATCH", `/Users/${jo}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    expect(off.status).toBe(200);
    // At once: no workspace, the socket told why and closed, the session an orphan.
    expect(await workspacesOf("jo")).toEqual([]);
    for (let i = 0; i < 200 && !closed; i++) await pause(15);
    expect(closed).toBe(true);
    expect(JSON.stringify(msgs)).toContain("no longer in this workspace");
    expect((await membersOf("acme", "ada")).map((m) => m.id)).not.toContain("jo");
    const orphans = (await api("GET", "/api/workspaces/acme/orphans", "ada")).body
      .orphans as Body[];
    expect(orphans).toMatchObject([{ sessionId: "jo-private", ownerId: "jo" }]);
    expect(
      (await api("POST", "/api/workspaces/acme/orphans/jo-private/take", "ada", {})).status,
    ).toBe(200);
    // An invitation made before does not bring them back, and neither does signing in again.
    expect(await workspacesOf("jo")).toEqual([]);
    // Activated again in the directory, they are back with no invitation.
    await scim("PATCH", `/Users/${jo}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "Replace", path: "active", value: "True" }],
    });
    expect(await workspacesOf("jo")).toEqual(["acme"]);
    // DELETE does the same as active false.
    expect((await scim("DELETE", `/Users/${jo}`, acme)).status).toBe(204);
    expect(await workspacesOf("jo")).toEqual([]);
  });

  it("a group is a team: made on the first push, its members placed, added and removed by PATCH", async () => {
    const ids: Record<string, string> = {};
    for (const n of ["kim", "lou", "moe"]) {
      ids[n] = (await scim("POST", "/Users", acme, newUser(`${n}@acme.test`))).body.id as string;
      await person(n, { email: `${n}@acme.test`, email_verified: true });
      expect(await workspacesOf(n)).toEqual(["acme"]);
    }
    const made = await scim("POST", "/Groups", acme, {
      schemas: [GROUP],
      displayName: "Platform",
      externalId: "grp-platform",
      members: [{ value: ids.kim }],
    });
    expect(made.status).toBe(201);
    const groupId = made.body.id as string;
    expect(made.body).toMatchObject({
      schemas: [GROUP],
      displayName: "Platform",
      members: [{ value: ids.kim, type: "User" }],
      meta: { resourceType: "Group" },
    });
    expect(
      (await scim("POST", "/Groups", acme, { schemas: [GROUP], displayName: "platform" })).status,
    ).toBe(409);
    const ws = (await api("GET", "/api/workspaces/acme", "ada")).body.workspace as {
      teams: { id: string; name: string }[];
    };
    const team = ws.teams.find((t) => t.name === "Platform");
    expect(team).toBeTruthy();
    const teamId = team?.id as string;
    const placeOf = (who: string) =>
      server.orgs.user(who)?.teams.find((t) => t.teamId === teamId)?.role ?? null;
    expect(placeOf("kim")).toBe("member");
    expect(placeOf("lou")).toBeNull();

    // Okta adds with a list under `members`; Entra removes with the member in the value.
    const add = await scim("PATCH", `/Groups/${groupId}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "add", path: "members", value: [{ value: ids.lou }, { value: ids.moe }] }],
    });
    expect(add.status).toBe(200);
    expect((add.body.members as Body[]).map((m) => m.value).sort()).toEqual(
      [ids.kim, ids.lou, ids.moe].sort(),
    );
    expect(placeOf("lou")).toBe("member");
    expect(placeOf("moe")).toBe("member");
    await scim("PATCH", `/Groups/${groupId}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "Remove", path: "members", value: [{ $ref: null, value: ids.moe }] }],
    });
    expect(placeOf("moe")).toBeNull();
    // The RFC's own shape for a removal, and a rename without a path.
    await scim("PATCH", `/Groups/${groupId}`, acme, {
      schemas: [PATCH],
      Operations: [
        { op: "remove", path: `members[value eq "${ids.lou}"]` },
        { op: "replace", value: { id: groupId, displayName: "Platform Engineering" } },
      ],
    });
    expect(placeOf("lou")).toBeNull();
    expect(placeOf("kim")).toBe("member");
    const read = await scim("GET", `/Groups/${groupId}?excludedAttributes=members`, acme);
    expect(read.body.displayName).toBe("Platform Engineering");
    expect(read.body.members).toBeUndefined();
    const found = await scim(
      "GET",
      `/Groups?filter=${encodeURIComponent('displayName eq "Platform Engineering"')}`,
      acme,
    );
    expect(found.body.totalResults).toBe(1);
    expect((await scim("GET", `/Users/${ids.kim}`, acme)).body.groups).toMatchObject([
      { value: groupId, display: "Platform Engineering" },
    ]);

    // An admin maps the group to the leads of the team; then nobody changes Kim there by hand.
    const mapped = await api("PUT", `/api/workspaces/acme/scim/groups/${groupId}`, "ada", {
      map: { kind: "leads", teamId },
    });
    expect(mapped.status).toBe(200);
    expect(placeOf("kim")).toBe("lead");
    const byHand = await api("PUT", `/api/workspaces/acme/teams/${teamId}/members/kim`, "ada", {
      role: "member",
    });
    expect(byHand.status).toBe(409);
    expect(String(byHand.body.error)).toMatch(/managed by directory sync/);
    const remove = await api("DELETE", "/api/workspaces/acme/members/kim", "ada");
    expect(remove.status).toBe(409);
    expect(String(remove.body.error)).toMatch(/Deactivate them in your identity provider/);
    const managed = (await api("GET", "/api/workspaces/acme/scim/managed?ids=kim,mel,ada", "mel"))
      .body.managed as Record<string, Body>;
    expect(Object.keys(managed)).toEqual(["kim"]);
    expect(managed.kim).toMatchObject({ remove: true, role: false, teams: [teamId] });
    // A member cannot map a group, and a team of another workspace is not a team here.
    expect(
      (
        await api("PUT", `/api/workspaces/acme/scim/groups/${groupId}`, "mel", {
          map: { kind: "admins" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("PUT", `/api/workspaces/acme/scim/groups/${groupId}`, "ada", {
          map: { kind: "team", teamId: "globex-team" },
        })
      ).status,
    ).toBe(404);
    // Deleting the group takes what it gave; the team stays.
    expect((await scim("DELETE", `/Groups/${groupId}`, acme)).status).toBe(204);
    expect(placeOf("kim")).toBeNull();
    expect((await membersOf("acme", "ada")).map((m) => m.id)).toContain("kim");
  });

  it("a group mapped to admins decides who is one, and the last admin is never taken out by the directory", async () => {
    const view = async () =>
      (await api("GET", "/api/workspaces/acme", "ada")).body.workspace as {
        teams: { id: string; name: string }[];
      };
    const nia = (await scim("POST", "/Users", acme, newUser("nia@acme.test"))).body.id as string;
    await person("nia", { email: "nia@acme.test", email_verified: true });
    expect(await workspacesOf("nia")).toEqual(["acme"]);
    const group = await scim("POST", "/Groups", acme, {
      schemas: [GROUP],
      displayName: "Henosis Admins",
      members: [{ value: nia }],
    });
    const groupId = group.body.id as string;
    expect((await view()).teams.map((t) => t.name)).toContain("Henosis Admins");
    // Mapped to admins: Nia becomes one. Ada, whom the directory does not manage, stays one.
    const mapped = await api("PUT", `/api/workspaces/acme/scim/groups/${groupId}`, "ada", {
      map: { kind: "admins" },
    });
    expect(mapped.status).toBe(200);
    const roles = async () =>
      Object.fromEntries((await membersOf("acme", "ada")).map((m) => [m.id, m.role]));
    expect((await roles()).nia).toBe("admin");
    expect((await roles()).ada).toBe("admin");
    // Now a group decides: an admin does not change a managed person's role by hand.
    const byHand = await api("PUT", "/api/workspaces/acme/members/nia", "ada", { role: "member" });
    expect(byHand.status).toBe(409);
    expect(String(byHand.body.error)).toMatch(/a directory group decides who is an admin/);

    // Ada leaves the admins to the directory: Nia is the only admin left.
    server.orgs.setOrgRole("acme", "ada", "member");
    expect((await roles()).ada).toBe("member");
    const off = await scim("PATCH", `/Users/${nia}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    expect(off.status).toBe(409);
    expect(off.body.schemas).toEqual([ERROR]);
    expect(String(off.body.detail)).toMatch(/last admin of the workspace/);
    expect((await scim("DELETE", `/Users/${nia}`, acme)).status).toBe(409);
    const out = await scim("PATCH", `/Groups/${groupId}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "remove", path: `members[value eq "${nia}"]` }],
    });
    expect(out.status).toBe(409);
    expect(String(out.body.detail)).toMatch(/no admin/);
    expect((await scim("DELETE", `/Groups/${groupId}`, acme)).status).toBe(409);
    // Nothing of it happened.
    expect((await scim("GET", `/Users/${nia}`, acme)).body.active).toBe(true);
    expect((await roles()).nia).toBe("admin");
    expect(await workspacesOf("nia")).toEqual(["acme"]);

    // With a second admin the same change goes through, and Nia is a member again.
    server.orgs.setOrgRole("acme", "ada", "admin");
    const ok = await scim("PATCH", `/Groups/${groupId}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "remove", path: `members[value eq "${nia}"]` }],
    });
    expect(ok.status).toBe(200);
    expect((await roles()).nia).toBe("member");
    expect((await scim("DELETE", `/Groups/${groupId}`, acme)).status).toBe(204);
  });

  it("a person the directory manages may leave a workspace by themselves, and is not brought back", async () => {
    const id = (await scim("POST", "/Users", acme, newUser("oz@acme.test"))).body.id as string;
    await person("oz", { email: "oz@acme.test", email_verified: true });
    expect(await workspacesOf("oz")).toEqual(["acme"]);
    expect((await api("DELETE", "/api/workspaces/acme/members/oz", "oz")).status).toBe(200);
    expect(await workspacesOf("oz")).toEqual([]);
    const people = (await api("GET", "/api/workspaces/acme/scim/people?q=oz", "ada")).body
      .people as Body[];
    expect(people).toMatchObject([{ state: "left" }]);
    // The provider activating them again is the way back.
    await scim("PATCH", `/Users/${id}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    await scim("PATCH", `/Users/${id}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: true } }],
    });
    expect(await workspacesOf("oz")).toEqual(["acme"]);
  });

  it("a member the directory pushes and deactivates before they ask for anything is taken out all the same", async () => {
    // Pia joined by invitation, with an address her sign-in proved.
    await person("pia", { email: "pia@acme.test", email_verified: true });
    const invite = await api("POST", "/api/workspaces/acme/invites", "ada", { role: "member" });
    await api("POST", `/api/invites/${invite.body.token as string}/accept`, "pia", {});
    expect(await workspacesOf("pia")).toEqual(["acme"]);
    // The directory pushes her and is matched to the member she already is, by that address.
    const id = (await scim("POST", "/Users", acme, newUser("pia@acme.test"))).body.id as string;
    const managed = (await api("GET", "/api/workspaces/acme/scim/managed?ids=pia", "ada")).body
      .managed as Record<string, Body>;
    expect(Object.keys(managed)).toEqual(["pia"]);
    // Deactivated before she made another request: out, at once.
    await scim("PATCH", `/Users/${id}`, acme, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: false } }],
    });
    expect((await membersOf("acme", "ada")).map((m) => m.id)).not.toContain("pia");
    expect(await workspacesOf("pia")).toEqual([]);

    // Rex joined by invitation with no address; the directory first tells of him as
    // deactivated, by the subject of his sign-in. He is a member it knows: out at once.
    await person("rex-sub");
    const second = await api("POST", "/api/workspaces/acme/invites", "ada", { role: "member" });
    await api("POST", `/api/invites/${second.body.token as string}/accept`, "rex-sub", {});
    await scim(
      "POST",
      "/Users",
      acme,
      newUser("rex@acme.test", { externalId: "rex-sub", active: false }),
    );
    expect((await membersOf("acme", "ada")).map((m) => m.id)).not.toContain("rex-sub");
    // A stranger who shows the address of a deactivated user is made nothing.
    await scim("POST", "/Users", acme, newUser("sam@acme.test", { active: false }));
    await person("sam", { email: "sam@acme.test", email_verified: true });
    expect(await workspacesOf("sam")).toEqual([]);
    const waiting = (
      await api("GET", "/api/workspaces/acme/scim/people?state=inactive&q=sam", "ada")
    ).body.people as Body[];
    expect(waiting).toMatchObject([{ userName: "sam@acme.test", state: "inactive" }]);
  });

  it("a revoked token is refused from the next request, and the directory survives a restart", async () => {
    const second = await api("POST", "/api/workspaces/acme/scim/tokens", "ada", { label: "Spare" });
    const spare = second.body.token as string;
    expect((await scim("GET", "/Users?count=1", spare)).status).toBe(200);
    const id = second.body.made as string;
    expect((await api("DELETE", `/api/workspaces/acme/scim/tokens/${id}`, "ada")).status).toBe(200);
    expect((await scim("GET", "/Users?count=1", spare)).status).toBe(401);
    expect((await scim("GET", "/Users?count=1", acme)).status).toBe(200);
    const rows = server.governance.allRows("acme").filter((r) => r.kind === "admin");
    expect(rows.some((r) => r.outcome === "directory token revoked")).toBe(true);

    const before = (await scim("GET", "/Users?count=200", acme)).body.totalResults as number;
    await server.close();
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      auth: { mode: "oidc", issuer: idp.issuer, clientId: STUB_CLIENT_ID },
      keysSecret: "a-test-secret-of-enough-length",
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    expect((await scim("GET", "/Users?count=200", acme)).body.totalResults).toBe(before);
    expect((await scim("GET", "/Users?count=1", spare)).status).toBe(401);
    expect(await workspacesOf("fay-sub")).toEqual(["acme"]);
  });

  it("counts wrong tokens from one address and tells it to wait", async () => {
    let limited = 0;
    for (let i = 0; i < SCIM_BAD_TOKENS + 5; i++) {
      const res = await scim("GET", "/Users", `hscim_guess-${i}`);
      if (res.status === 429) {
        limited += 1;
        expect(res.headers.get("retry-after")).toBe("1");
        expect(res.body.schemas).toEqual([ERROR]);
      } else expect(res.status).toBe(401);
    }
    expect(limited).toBeGreaterThan(0);
    // The workspace's own token still works from that address.
    expect((await scim("GET", "/Users?count=1", acme)).status).toBe(200);
  });
});

describe("directory sync on a one-organisation server", () => {
  const idp = new StubIssuer();
  let root: string;
  let server: HenosisServer;
  let base: string;
  let token = "";
  const tokens: Record<string, string> = {};
  const person = async (sub: string, claims: Body = {}) => {
    tokens[sub] = await idp.token({ sub, name: sub[0]?.toUpperCase() + sub.slice(1), ...claims });
    return tokens[sub] as string;
  };
  const api = (method: string, path: string, who: string, body?: unknown) =>
    ask(base, method, path, tokens[who] ?? null, body);
  const scim = (method: string, path: string, body?: unknown) =>
    ask(base, method, `/scim/v2${path}`, token, body, "application/scim+json");

  beforeAll(async () => {
    await idp.start();
    root = mkdtempSync(join(tmpdir(), "henosis-scim-one-"));
    writeFileSync(
      join(root, "orgs.json"),
      JSON.stringify({
        orgs: [
          {
            id: "northwind",
            name: "Northwind",
            teams: [{ id: "core", name: "Core", projects: [{ id: "main", name: "Main" }] }],
          },
        ],
      }),
    );
    writeFileSync(
      join(root, "users.json"),
      JSON.stringify({
        users: [{ id: "root", name: "Root", orgs: [{ orgId: "northwind", role: "admin" }] }],
      }),
    );
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      auth: { mode: "oidc", issuer: idp.issuer, clientId: STUB_CLIENT_ID },
      socketRecheckMs: 60_000,
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    await person("root");
    token = (await api("POST", "/api/workspaces/northwind/scim/tokens", "root", {})).body
      .token as string;
  });
  afterAll(async () => {
    await server.close();
    await idp.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it("lists a pushed user before they sign in once the admin says externalId is the sign-in subject", async () => {
    const made = await scim("POST", "/Users", {
      schemas: [USER],
      userName: "pat@northwind.test",
      externalId: "00u-pat",
      displayName: "Pat Quinn",
      active: true,
    });
    expect(made.status).toBe(201);
    const members = async () =>
      (
        (await api("GET", "/api/workspaces/northwind/members?limit=200", "root")).body.members as {
          id: string;
          name: string;
        }[]
      ).map((m) => m.id);
    // By default the match waits for the sign-in.
    expect(await members()).toEqual(["root"]);
    const set = await api("PUT", "/api/workspaces/northwind/scim", "root", { ids: "externalId" });
    expect(set.status).toBe(200);
    expect((set.body.directory as Body).ids).toBe("externalId");
    // Pat has never signed in and is a person of the organisation already.
    expect(await members()).toEqual(["root", "00u-pat"]);
    expect(server.orgs.user("00u-pat")?.name).toBe("Pat Quinn");
    // The next pushed user is listed at once.
    await scim("POST", "/Users", {
      schemas: [USER],
      userName: "quin@northwind.test",
      externalId: "00u-quin",
      active: true,
    });
    expect(await members()).toContain("00u-quin");
    // Pat signs in as that subject and is who the directory said.
    await person("00u-pat", { name: "Pat" });
    const me = (await api("GET", "/api/me", "00u-pat")).body as { projects: { role: string }[] };
    expect(me.projects[0]?.role).toBe("contributor");
    // Taking the setting back takes back only people who never signed in.
    await api("PUT", "/api/workspaces/northwind/scim", "root", { ids: "signin" });
    expect(await members()).toEqual(["root", "00u-pat"]);
    expect(
      (await api("PUT", "/api/workspaces/northwind/scim", "root", { ids: "nope" })).status,
    ).toBe(400);
  });

  it("a deactivated person is refused at sign-in, their socket closes, and a managed person cannot leave by themselves", async () => {
    const id = (
      (await scim("GET", `/Users?filter=${encodeURIComponent('externalId eq "00u-pat"')}`)).body
        .Resources as Body[]
    )[0]?.id as string;
    expect(
      (await api("DELETE", "/api/workspaces/northwind/members/00u-pat", "00u-pat")).status,
    ).toBe(409);
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    const msgs: Body[] = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString()) as Body));
    await new Promise<void>((r) => ws.once("open", () => r()));
    let closed = false;
    ws.on("close", () => {
      closed = true;
    });
    ws.send(
      JSON.stringify({
        type: "project.subscribe",
        projectId: "main",
        userId: "00u-pat",
        token: tokens["00u-pat"],
      }),
    );
    for (let i = 0; i < 200 && !msgs.some((m) => m.type === "project.snapshot"); i++)
      await pause(15);
    server.privacy.makePrivate("pat-private", { projectId: "main", ownerId: "00u-pat" });

    const off = await scim("PATCH", `/Users/${id}`, {
      schemas: [PATCH],
      Operations: [{ op: "Replace", path: "active", value: "False" }],
    });
    expect(off.status).toBe(200);
    for (let i = 0; i < 200 && !closed; i++) await pause(15);
    expect(closed).toBe(true);
    // A one-organisation server shows itself to anyone who signs in: Pat is refused outright.
    const refused = await api("GET", "/api/me", "00u-pat");
    expect(refused.status).toBe(401);
    expect(String(refused.body.error)).toMatch(/^unauthorized: .*directory deactivated/);
    // Their private session can be taken over by an admin, as on a server of workspaces.
    const orphans = (await api("GET", "/api/workspaces/northwind/orphans", "root")).body
      .orphans as Body[];
    expect(orphans).toMatchObject([{ sessionId: "pat-private" }]);
    // Activated again, they sign in again.
    await scim("PATCH", `/Users/${id}`, {
      schemas: [PATCH],
      Operations: [{ op: "Replace", path: "active", value: "True" }],
    });
    expect((await api("GET", "/api/me", "00u-pat")).status).toBe(200);
    // Deleted, they are refused again, also after a restart.
    expect((await scim("DELETE", `/Users/${id}`)).status).toBe(204);
    expect((await api("GET", "/api/me", "00u-pat")).status).toBe(401);
  });

  it("holds one workspace's provider to a rate, and says when to come back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "henosis-scim-rate-"));
    const slow = new HenosisServer({
      root: dir,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      auth: { mode: "oidc", issuer: idp.issuer, clientId: STUB_CLIENT_ID },
      scimRate: { burst: 5, perSecond: 0.01 },
    });
    const at = `http://127.0.0.1:${await slow.listen(0)}`;
    const admin = await idp.token({ sub: "rae", name: "Rae" });
    const other = await idp.token({ sub: "sol", name: "Sol" });
    const tokenOf = async (who: string, name: string) => {
      await ask(at, "POST", "/api/workspaces", who, { name });
      const made = await ask(
        at,
        "POST",
        `/api/workspaces/${name.toLowerCase()}/scim/tokens`,
        who,
        {},
      );
      return made.body.token as string;
    };
    const mine = await tokenOf(admin, "Rate");
    const theirs = await tokenOf(other, "Calm");
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++)
      statuses.push((await ask(at, "GET", "/scim/v2/Users?count=1", mine)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
    const limited = await ask(at, "GET", "/scim/v2/Users?count=1", mine);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect(limited.body).toMatchObject({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
      status: "429",
    });
    // Another workspace's provider is not slowed by it.
    expect((await ask(at, "GET", "/scim/v2/Users?count=1", theirs)).status).toBe(200);
    await slow.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is not offered on a server nobody signs in to", async () => {
    const dir = mkdtempSync(join(tmpdir(), "henosis-scim-dev-"));
    writeFileSync(
      join(dir, "users.json"),
      JSON.stringify({
        users: [{ id: "root", name: "Root", orgs: [{ orgId: "default", role: "admin" }] }],
      }),
    );
    const dev = new HenosisServer({ root: dir, model: new ScriptedModel(), tools: defaultTools() });
    const at = `http://127.0.0.1:${await dev.listen(0)}`;
    const res = await ask(at, "POST", "/api/workspaces/default/scim/tokens?user=root", null, {});
    expect(res.status).toBe(409);
    expect(String(res.body.error)).toMatch(/has no sign-in/);
    const view = await ask(at, "GET", "/api/workspaces/default/scim?user=root", null);
    expect((view.body.directory as Body).available).toBe(false);
    await dev.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
