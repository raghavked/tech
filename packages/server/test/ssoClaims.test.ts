/**
 * The directory mapping's claims take effect (packages/server/src/auth.ts `useMapping`): the
 * claim that names a person and the claim that carries the groups come from `sso` in
 * orgs.json, and a change to the mapping through `PUT /api/sso` holds from the next token
 * without a restart. Against the stub issuer.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HenosisServer } from "../src/server.js";
import { STUB_CLIENT_ID, StubIssuer } from "./stubIssuer.js";

const orgsFile = (sso: Record<string, unknown>) => ({
  sso,
  orgs: [
    {
      id: "northwind",
      name: "Northwind",
      teams: [{ id: "payments", name: "Payments", projects: [{ id: "billing", name: "Billing" }] }],
    },
  ],
});
const users = {
  users: [{ id: "root", name: "Root", orgs: [{ orgId: "northwind", role: "admin" }] }],
};

describe("the directory mapping's claims", () => {
  const idp = new StubIssuer();
  const roots: string[] = [];
  const servers: HenosisServer[] = [];

  const start = async (sso: Record<string, unknown>) => {
    const dir = mkdtempSync(join(tmpdir(), "henosis-ssoclaims-"));
    roots.push(dir);
    writeFileSync(join(dir, "orgs.json"), JSON.stringify(orgsFile(sso)));
    writeFileSync(join(dir, "users.json"), JSON.stringify(users));
    const server = new HenosisServer({
      root: dir,
      model: new ScriptedModel(),
      tools: defaultTools(),
      auth: { mode: "oidc", issuer: idp.issuer, clientId: STUB_CLIENT_ID },
    });
    servers.push(server);
    return `http://127.0.0.1:${await server.listen(0)}`;
  };
  const me = async (base: string, token: string) => {
    const res = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(() => idp.start());
  afterAll(() => idp.stop());
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it("names a person by email and reads groups from the claim the mapping names", async () => {
    const base = await start({
      name: "Acme ID",
      userIdClaim: "email",
      groupsClaim: "roles",
      teams: { "acme-payments": "payments" },
    });
    const token = await idp.token({
      sub: "x-91",
      email: "ana@acme.test",
      email_verified: true,
      name: "Ana",
      roles: ["acme-payments"],
      // The default claim is not read once the mapping names another.
      groups: ["nobody-maps-this"],
    });
    const who = await me(base, token);
    expect(who.status).toBe(200);
    expect(who.body.user).toMatchObject({ id: "ana@acme.test" });
    expect(JSON.stringify(who.body.projects)).toContain("billing");

    // The web app is told which claim to read, so the id it asserts is the one the server reads.
    const auth = (await (await fetch(`${base}/api/auth`)).json()) as Record<string, unknown>;
    expect(auth).toMatchObject({ mode: "oidc", userIdClaim: "email" });

    // A token without the claim names nobody.
    const bare = await idp.token({ sub: "x-92" });
    expect((await me(base, bare)).status).toBe(401);
  });

  it("keeps `sub` and `groups` when the mapping names neither", async () => {
    const base = await start({ teams: { "acme-payments": "payments" } });
    const token = await idp.token({
      sub: "x-91",
      email: "ana@acme.test",
      email_verified: true,
      groups: ["acme-payments"],
    });
    const who = await me(base, token);
    expect(who.body.user).toMatchObject({ id: "x-91" });
    expect(JSON.stringify(who.body.projects)).toContain("billing");
    const auth = (await (await fetch(`${base}/api/auth`)).json()) as Record<string, unknown>;
    expect(auth.userIdClaim).toBeUndefined();
  });

  it("follows a change to the mapping without a restart", async () => {
    const base = await start({ teams: { "acme-payments": "payments" } });
    const root = await idp.token({ sub: "root", name: "Root" });
    const ana = await idp.token({
      sub: "x-91",
      email: "ana@acme.test",
      email_verified: true,
      roles: ["acme-payments"],
    });
    expect((await me(base, ana)).body.user).toMatchObject({ id: "x-91" });
    const put = await fetch(`${base}/api/sso`, {
      method: "PUT",
      headers: { authorization: `Bearer ${root}`, "content-type": "application/json" },
      body: JSON.stringify({
        sso: { userIdClaim: "email", groupsClaim: "roles", teams: { "acme-payments": "payments" } },
      }),
    });
    expect(put.status).toBe(200);
    const after = await me(base, ana);
    expect(after.body.user).toMatchObject({ id: "ana@acme.test" });
    expect(JSON.stringify(after.body.projects)).toContain("billing");
  });
});
