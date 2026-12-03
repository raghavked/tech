/**
 * Single sign-on at size (orgs.ts, teamsApi.ts, server.ts): the people a token named are kept
 * across a restart, a socket whose sign-in ended is closed within a minute, and the directory
 * mapping of a one-organisation server is read and set over HTTP by its admins. The provider
 * is a stub this file runs on 127.0.0.1.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { type CryptoKey, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { AuditRow } from "../src/audit.js";
import { OrgRegistry } from "../src/orgs.js";
import { HenosisServer } from "../src/server.js";
import { FileStore } from "../src/store/index.js";

const CLIENT_ID = "henosis-web";

class Provider {
  issuer = "";
  private http: Server | null = null;
  private key!: { privateKey: CryptoKey; publicJwk: JWK };

  async start(): Promise<void> {
    const pair = await generateKeyPair("RS256");
    this.key = { privateKey: pair.privateKey, publicJwk: await exportJWK(pair.publicKey) };
    this.http = createServer((req, res) => {
      const reply = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/.well-known/openid-configuration")
        return reply({
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/keys`,
        });
      if (req.url === "/keys")
        return reply({ keys: [{ ...this.key.publicJwk, kid: "k1", alg: "RS256", use: "sig" }] });
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => this.http?.listen(0, "127.0.0.1", () => r()));
    const addr = this.http.address();
    this.issuer = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }

  token(claims: Record<string, unknown>, expiresIn = "10m"): Promise<string> {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(this.issuer)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(this.key.privateKey);
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
  }
}

const orgs = {
  sso: {
    name: "Acme ID",
    teams: {
      "acme-payments": "payments",
      "acme-payments-leads": { teamId: "payments", role: "lead" },
    },
  },
  orgs: [
    {
      id: "northwind",
      name: "Northwind",
      teams: [
        { id: "payments", name: "Payments", projects: [{ id: "billing", name: "Billing" }] },
        { id: "growth", name: "Growth", projects: [{ id: "onboarding", name: "Onboarding" }] },
      ],
    },
  ],
};
const users = {
  users: [{ id: "root", name: "Root", orgs: [{ orgId: "northwind", role: "admin" }] }],
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("people a token named are kept across a restart", () => {
  it("writes a person once, reads them back, and never undoes what an admin changed since", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-sso-"));
    writeFileSync(join(root, "orgs.json"), JSON.stringify(orgs));
    const store = new FileStore(root);
    let writes = 0;
    const counted = Object.create(store) as FileStore;
    counted.writeDoc = (name: string, json: unknown) => {
      if (name.startsWith("sso-users.")) writes += 1;
      store.writeDoc(name, json);
    };
    const first = new OrgRegistry(counted);
    first.keepResolved = true;
    const mia = {
      userId: "mia",
      name: "Mia Okafor",
      email: "mia@acme.test",
      groups: ["acme-payments"],
      verified: true,
    };
    first.resolve(mia);
    expect(writes).toBe(1);
    // The same token again changes nothing, so nothing is written.
    first.resolve(mia);
    first.resolve(mia);
    expect(writes).toBe(1);
    // A person the provider did not verify is never kept.
    first.resolve({ ...mia, userId: "guest", verified: false });
    expect(writes).toBe(1);
    // After a restart the person is still known: her name, and what her groups gave her.
    const second = new OrgRegistry(new FileStore(root));
    expect(second.members("northwind")).toEqual([
      { id: "mia", name: "Mia Okafor", email: "mia@acme.test", role: "member" },
    ]);
    expect(second.user("mia")?.teams).toEqual([{ teamId: "payments", role: "member" }]);
    // Her group changed in the directory: the next sign-in writes her again.
    first.resolve({ ...mia, groups: ["acme-payments-leads"] });
    expect(writes).toBe(2);
    expect(new OrgRegistry(new FileStore(root)).user("mia")?.teams).toEqual([
      { teamId: "payments", role: "lead" },
    ]);
    // What is kept is what the directory said, never the merged row: a role users.json gives
    // her after the fact wins on the next start, as it does while the server runs.
    writeFileSync(
      join(root, "users.json"),
      JSON.stringify({
        users: [{ id: "mia", name: "Mia", teams: [{ teamId: "payments", role: "member" }] }],
      }),
    );
    const third = new OrgRegistry(new FileStore(root));
    expect(third.user("mia")?.teams).toEqual([{ teamId: "payments", role: "member" }]);
    expect(third.user("mia")?.name).toBe("Mia");
    rmSync(root, { recursive: true });
  });

  it("keeps nothing where the server does not ask it to", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-sso-"));
    writeFileSync(join(root, "orgs.json"), JSON.stringify(orgs));
    const store = new FileStore(root);
    const reg = new OrgRegistry(store);
    reg.resolve({
      userId: "mia",
      name: "Mia",
      email: null,
      groups: ["acme-payments"],
      verified: true,
    });
    expect(store.listDocs().filter((n) => n.startsWith("sso-users."))).toEqual([]);
    rmSync(root, { recursive: true });
  });
});

describe("a one-organisation server under single sign-on", () => {
  const idp = new Provider();
  let root: string;
  let server: HenosisServer;
  let base = "";
  const start = async () => {
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      auth: { mode: "oidc", issuer: idp.issuer, clientId: CLIENT_ID },
      socketRecheckMs: 150,
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  };
  const call = async (method: string, path: string, token: string | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as never };
  };

  beforeAll(async () => {
    await idp.start();
    root = mkdtempSync(join(tmpdir(), "henosis-sso-"));
    writeFileSync(join(root, "orgs.json"), JSON.stringify(orgs));
    writeFileSync(join(root, "users.json"), JSON.stringify(users));
    await start();
  });
  afterAll(async () => {
    await server.close();
    await idp.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it("still lists a person who signed in before the restart, by name and by team", async () => {
    const mia = await idp.token({
      sub: "mia",
      name: "Mia Okafor",
      groups: ["acme-payments-leads"],
    });
    expect((await call("GET", "/api/me", mia)).status).toBe(200);
    expect(server.orgs.members("northwind").map((m) => m.id)).toEqual(["root", "mia"]);
    await server.close();
    await start();
    // Nobody has signed in since: the list and the lead's standing are there all the same.
    expect(server.orgs.members("northwind")).toEqual([
      { id: "root", name: "Root", email: null, role: "admin" },
      { id: "mia", name: "Mia Okafor", email: null, role: "member" },
    ]);
    expect(server.orgs.leadsTeam("mia", "payments")).toBe(true);
  });

  it("closes a socket once its token has expired, and leaves one that is still good", async () => {
    const open = (token: string) =>
      new Promise<{
        ws: WebSocket;
        msgs: { type: string; message?: string }[];
        closed: () => boolean;
      }>((resolve) => {
        const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
        const msgs: { type: string; message?: string }[] = [];
        let closed = false;
        ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString())));
        ws.on("close", () => {
          closed = true;
        });
        ws.on("error", () => {});
        ws.once("open", () => {
          ws.send(
            JSON.stringify({
              type: "join",
              sessionId: `s-${msgs.length}-${Math.random().toString(36).slice(2, 8)}`,
              projectId: "billing",
              branch: "main",
              token,
              actor: { id: "mia", kind: "human", name: "Mia" },
            }),
          );
          resolve({ ws, msgs, closed: () => closed });
        });
      });
    const short = await open(await idp.token({ sub: "mia", groups: ["acme-payments"] }, "2s"));
    const long = await open(await idp.token({ sub: "mia", groups: ["acme-payments"] }, "10m"));
    await pause(400);
    expect(short.msgs.some((m) => m.type === "snapshot")).toBe(true);
    expect(short.closed()).toBe(false);
    // Past the token's two seconds the next look closes it, with the reason said first.
    const deadline = Date.now() + 8000;
    while (!short.closed() && Date.now() < deadline) await pause(50);
    expect(short.closed()).toBe(true);
    expect(short.msgs.filter((m) => m.type === "error").map((m) => m.message)).toEqual([
      "unauthorized: the token has expired",
    ]);
    expect(long.closed()).toBe(false);
    expect(long.msgs.some((m) => m.type === "error")).toBe(false);
    long.ws.close();
  });

  it("answers the directory mapping to an admin and nobody else", async () => {
    const admin = await idp.token({ sub: "root" });
    const mia = await idp.token({ sub: "mia", groups: ["acme-payments-leads"] });
    expect((await call("GET", "/api/sso", null)).status).toBe(401);
    // A team lead is not an admin of the organisation.
    const asLead = await call("GET", "/api/sso", mia);
    expect(asLead.status).toBe(403);
    expect(JSON.stringify(asLead.body)).not.toContain("acme-payments");
    expect(
      (await call("PUT", "/api/sso", mia, { sso: { teams: { everyone: "payments" } } })).status,
    ).toBe(403);
    const read = await call("GET", "/api/sso", admin);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ canManage: true, sso: { name: "Acme ID" } });
  });

  it("sets it, refuses a mapping to nowhere by name, and places people by it at once", async () => {
    const admin = await idp.token({ sub: "root" });
    const nowhere = await call("PUT", "/api/sso", admin, {
      sso: { teams: { "acme-growth": "grwth" } },
    });
    expect(nowhere.status).toBe(400);
    expect((nowhere.body as { error: string }).error).toBe(
      "Group acme-growth maps to grwth, which is not a team here.",
    );
    const unknown = await call("PUT", "/api/sso", admin, { sso: { groups: {} } });
    expect(unknown.status).toBe(400);
    expect((unknown.body as { error: string }).error).toContain('"groups" is not a field of it');
    const stray = await call("PUT", "/api/sso", admin, { sso: null, also: 1 });
    expect((stray.body as { error: string }).error).toContain('"also" is not part of this request');
    // Nothing of a refused request was kept.
    expect(server.orgs.sso?.teams).toHaveProperty("acme-payments");
    const set = await call("PUT", "/api/sso", admin, {
      sso: {
        name: "Acme ID",
        teams: { "acme-growth": { teamId: "growth", role: "lead" } },
        orgs: { "acme-admins": { orgId: "northwind", role: "admin" } },
      },
    });
    expect(set.status).toBe(200);
    // It is in the orgs document, where a hand-written one would be.
    expect((new FileStore(root).readDoc("orgs") as typeof orgs).sso.teams).toEqual({
      "acme-growth": { teamId: "growth", role: "lead" },
    });
    // What the old mapping gave is gone at once: Mia no longer leads Payments.
    expect(server.orgs.leadsTeam("mia", "payments")).toBe(false);
    // The next sign-in is placed by the new one.
    const noor = await idp.token({ sub: "noor", name: "Noor", groups: ["acme-growth"] });
    expect((await call("GET", "/api/me", noor)).status).toBe(200);
    expect(server.orgs.leadsTeam("noor", "growth")).toBe(true);
    // The change is a row of the trail.
    const rows = (
      (await call("GET", "/api/governance/northwind/audit?agent=admin", admin)).body as {
        rows: AuditRow[];
      }
    ).rows;
    expect(rows[0]).toMatchObject({
      outcome: "directory mapping set",
      askedBy: [{ id: "root", name: "Root" }],
      note: "Directory mapping set: 2 groups place people",
    });
    // Removed with null.
    expect((await call("PUT", "/api/sso", admin, { sso: null })).body).toMatchObject({ sso: null });
    expect(server.orgs.sso).toBeNull();
  });
});

describe("the directory mapping elsewhere", () => {
  it("does not exist on a server of workspaces, and is its owner's on a dev server", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-sso-"));
    const strict = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
    });
    const base = `http://127.0.0.1:${await strict.listen(0)}`;
    await fetch(`${base}/api/workspaces?user=ana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Acme" }),
    });
    const res = await fetch(`${base}/api/sso?user=ana`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain(
      "A server of workspaces has no directory mapping",
    );
    await strict.close();
    rmSync(root, { recursive: true, force: true });

    const own = mkdtempSync(join(tmpdir(), "henosis-sso-"));
    const dev = new HenosisServer({
      root: own,
      model: new ScriptedModel(),
      tools: defaultTools(),
      token: "shared-secret",
    });
    const devBase = `http://127.0.0.1:${await dev.listen(0)}`;
    // Without the shared token the route answers nobody.
    expect((await fetch(`${devBase}/api/sso?user=ana`)).status).toBe(401);
    const ok = await fetch(`${devBase}/api/sso?user=ana&token=shared-secret`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ sso: null, canManage: true });
    await dev.close();
    rmSync(own, { recursive: true, force: true });
  });
});
