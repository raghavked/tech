/**
 * A company sign-in that ends before its token does (packages/server/src/revocation.ts,
 * auth.ts), against the stub issuer: an OpenID Connect back-channel logout, token
 * introspection on the re-check of an open socket, and what happens to the places a person's
 * directory groups gave them when their groups change or they never come back.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { authConfigFromEnv } from "../src/auth.js";
import { BACKCHANNEL_LOGOUT_PATH, HenosisServer, type ServerOptions } from "../src/server.js";
import { STUB_CLIENT_ID, STUB_CLIENT_SECRET, StubIssuer } from "./stubIssuer.js";

const orgs = {
  sso: {
    teams: { "acme-payments": "payments" },
    orgs: { "acme-everyone": "northwind" },
  },
  orgs: [
    {
      id: "northwind",
      name: "Northwind",
      teams: [{ id: "payments", name: "Payments", projects: [{ id: "billing", name: "Billing" }] }],
    },
  ],
};
const users = {
  users: [{ id: "root", name: "Root", orgs: [{ orgId: "northwind", role: "admin" }] }],
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A socket that subscribed to the project with a token, and what became of it. */
class Line {
  readonly ws: WebSocket;
  readonly msgs: { type: string; message?: string }[] = [];
  closed = false;
  constructor(base: string) {
    this.ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
    this.ws.on("message", (raw) => this.msgs.push(JSON.parse(raw.toString())));
    this.ws.on("close", () => {
      this.closed = true;
    });
    this.ws.on("error", () => {});
  }
  async subscribe(userId: string, token: string): Promise<this> {
    await new Promise<void>((r) => this.ws.once("open", () => r()));
    this.ws.send(
      JSON.stringify({ type: "project.subscribe", projectId: "billing", userId, token }),
    );
    await this.until(() =>
      this.msgs.some((m) => m.type === "project.snapshot" || m.type === "error"),
    );
    return this;
  }
  async until(ok: () => boolean, ms = 4000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (ok()) return true;
      await pause(20);
    }
    return ok();
  }
  errors(): string[] {
    return this.msgs.flatMap((m) => (m.type === "error" ? [String(m.message)] : []));
  }
}

describe("a sign-in the provider ends", () => {
  const idp = new StubIssuer();
  const roots: string[] = [];
  const servers: HenosisServer[] = [];
  const lines: Line[] = [];

  const start = async (
    extra: Partial<ServerOptions> = {},
    auth: Record<string, unknown> = {},
    root?: string,
  ) => {
    const dir = root ?? mkdtempSync(join(tmpdir(), "henosis-revoke-"));
    if (!root) {
      roots.push(dir);
      writeFileSync(join(dir, "orgs.json"), JSON.stringify(orgs));
      writeFileSync(join(dir, "users.json"), JSON.stringify(users));
    }
    const server = new HenosisServer({
      root: dir,
      model: new ScriptedModel(),
      tools: defaultTools(),
      auth: { mode: "oidc", issuer: idp.issuer, clientId: STUB_CLIENT_ID, ...auth },
      socketRecheckMs: 100,
      ...extra,
    });
    servers.push(server);
    const base = `http://127.0.0.1:${await server.listen(0)}`;
    return { server, base, dir };
  };
  const line = async (base: string, userId: string, token: string) => {
    const l = await new Line(base).subscribe(userId, token);
    lines.push(l);
    return l;
  };
  const me = async (base: string, token: string) =>
    (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).status;
  const logout = (base: string, token: string | null, method = "POST") =>
    fetch(`${base}${BACKCHANNEL_LOGOUT_PATH}`, {
      method,
      ...(method === "POST"
        ? {
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: token === null ? "" : new URLSearchParams({ logout_token: token }).toString(),
          }
        : {}),
    });

  beforeAll(async () => {
    await idp.start();
  });
  afterEach(async () => {
    for (const l of lines.splice(0)) l.ws.close();
    for (const s of servers.splice(0)) await s.close();
    idp.revoked.clear();
    idp.introspected = 0;
    idp.down = false;
    idp.introspection = true;
  });
  afterAll(async () => {
    await idp.stop();
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  it("reads the client secret and the two periods from the environment", () => {
    const base = { HENOSIS_OIDC_ISSUER: "https://id.example.com", HENOSIS_OIDC_CLIENT_ID: "web" };
    expect(authConfigFromEnv(base)).toEqual({
      mode: "oidc",
      issuer: "https://id.example.com",
      clientId: "web",
    });
    expect(
      authConfigFromEnv({
        ...base,
        HENOSIS_OIDC_CLIENT_SECRET: " s3cret ",
        HENOSIS_OIDC_INTROSPECT_SECONDS: "30",
        HENOSIS_OIDC_ABSENT_DAYS: "14",
      }),
    ).toMatchObject({ clientSecret: "s3cret", introspectSeconds: 30, absentDays: 14 });
    expect(() => authConfigFromEnv({ ...base, HENOSIS_OIDC_INTROSPECT_SECONDS: "1" })).toThrow(
      /whole number from 10 to 3600/,
    );
    expect(() => authConfigFromEnv({ ...base, HENOSIS_OIDC_ABSENT_DAYS: "soon" })).toThrow(
      /HENOSIS_OIDC_ABSENT_DAYS/,
    );
  });

  it("a back-channel logout ends that person's sockets and refuses their tokens from then on", async () => {
    const { base, dir } = await start({ socketRecheckMs: 60_000 });
    const ana = await idp.token({ sub: "ana", name: "Ana" }, { issuedAgo: 60 });
    const bo = await idp.token({ sub: "bo", name: "Bo" }, { issuedAgo: 60 });
    const anaLine = await line(base, "ana", ana);
    const boLine = await line(base, "bo", bo);
    expect(await me(base, ana)).toBe(200);

    const token = await idp.logoutToken({ sub: "ana" });
    const res = await logout(base, token);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    // At once, not at the next round of re-checks: the socket is told why and closed.
    expect(await anaLine.until(() => anaLine.closed)).toBe(true);
    expect(anaLine.errors().join(" ")).toMatch(/^unauthorized: your sign-in was ended by /);
    expect(await me(base, ana)).toBe(401);
    // Nobody else is touched.
    expect(boLine.closed).toBe(false);
    expect(await me(base, bo)).toBe(200);
    // The same logout token again changes nothing and is still answered 200.
    expect((await logout(base, token)).status).toBe(200);
    // Signing in again gives a token issued after the logout: that one is good.
    await pause(1100);
    const later = await idp.token({ sub: "ana", name: "Ana" });
    expect(await me(base, later)).toBe(200);
    // A restart remembers: the old token is still refused.
    const second = await start({}, {}, dir);
    expect(await me(second.base, ana)).toBe(401);
    expect(await me(second.base, later)).toBe(200);
  });

  it("a logout that names a session ends that session only", async () => {
    const { base } = await start({ socketRecheckMs: 60_000 });
    const laptop = await idp.token(
      { sub: "cy", name: "Cy", sid: "sess-laptop" },
      { issuedAgo: 30 },
    );
    const phone = await idp.token({ sub: "cy", name: "Cy", sid: "sess-phone" }, { issuedAgo: 30 });
    const onLaptop = await line(base, "cy", laptop);
    const onPhone = await line(base, "cy", phone);
    expect(
      (await logout(base, await idp.logoutToken({ sub: "cy", sid: "sess-laptop" }))).status,
    ).toBe(200);
    expect(await onLaptop.until(() => onLaptop.closed)).toBe(true);
    expect(await me(base, laptop)).toBe(401);
    await pause(150);
    expect(onPhone.closed).toBe(false);
    expect(await me(base, phone)).toBe(200);
  });

  it("refuses what is not a logout token from the provider, and nothing changes", async () => {
    const { base } = await start({ socketRecheckMs: 60_000 });
    const dee = await idp.token({ sub: "dee", name: "Dee" }, { issuedAgo: 60 });
    const deeLine = await line(base, "dee", dee);
    const bad: [string | null, RegExp][] = [
      [await idp.logoutToken({ sub: "dee" }, { strangerKey: true }), /signature|unknown key/],
      [await idp.logoutToken({ sub: "dee" }, { audience: "another-app" }), /another audience/],
      [await idp.logoutToken({ sub: "dee" }, { noEvent: true }), /no logout event/],
      [await idp.logoutToken({ sub: "dee" }, { nonce: "n-1" }), /carries a nonce/],
      [await idp.logoutToken({}), /neither a person nor a session/],
      [
        await idp.logoutToken({ sub: "dee" }, { issuedAt: Math.floor(Date.now() / 1000) - 3600 }),
        /too old/,
      ],
      // An ID token is not a logout token.
      [dee, /no logout event/],
      ["not.a.jwt", /./],
      [null, /logout_token is required/],
    ];
    for (const [token, why] of bad) {
      const res = await logout(base, token);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; error_description: string };
      expect(body.error).toBe("invalid_request");
      expect(body.error_description).toMatch(why);
    }
    expect((await logout(base, null, "GET")).status).toBe(405);
    await pause(150);
    expect(deeLine.closed).toBe(false);
    expect(await me(base, dee)).toBe(200);
    // A server that signs nobody in through a provider has no such route.
    const dir = mkdtempSync(join(tmpdir(), "henosis-revoke-dev-"));
    roots.push(dir);
    const dev = new HenosisServer({ root: dir, model: new ScriptedModel(), tools: defaultTools() });
    servers.push(dev);
    const at = `http://127.0.0.1:${await dev.listen(0)}`;
    expect((await logout(at, await idp.logoutToken({ sub: "dee" }))).status).toBe(404);
  });

  it("asks the provider about an open socket's token, and closes the socket when it says inactive", async () => {
    const { base } = await start({}, { clientSecret: STUB_CLIENT_SECRET, introspectSeconds: 0.2 });
    const eve = await idp.token({ sub: "eve", name: "Eve" });
    const first = await line(base, "eve", eve);
    const second = await line(base, "eve", eve);
    await pause(450);
    // Asked with the client's own credentials, and once per period for both sockets together.
    expect(idp.introspected).toBeGreaterThan(0);
    expect(idp.introspected).toBeLessThanOrEqual(4);
    expect(idp.lastAuthorization).toBe(
      `Basic ${Buffer.from(`${STUB_CLIENT_ID}:${STUB_CLIENT_SECRET}`).toString("base64")}`,
    );
    expect(first.closed).toBe(false);
    // The provider cannot be reached for a while: nothing ends.
    idp.down = true;
    await pause(450);
    expect(first.closed).toBe(false);
    expect(await me(base, eve)).toBe(200);
    idp.down = false;
    // The provider ends the sign-in; the token itself is still good for ten minutes.
    idp.revoked.add(eve);
    expect(await first.until(() => first.closed && second.closed)).toBe(true);
    expect(first.errors().join(" ")).toMatch(/^unauthorized: your sign-in was ended by /);
    // Refused from then on, on every route, without asking again.
    const asked = idp.introspected;
    expect(await me(base, eve)).toBe(401);
    expect(await me(base, eve)).toBe(401);
    expect(idp.introspected).toBe(asked);
  });

  it("does not ask without a client secret, nor when discovery names no endpoint", async () => {
    const plain = await start();
    const fay = await idp.token({ sub: "fay", name: "Fay" });
    const l1 = await line(plain.base, "fay", fay);
    idp.revoked.add(fay);
    await pause(350);
    expect(idp.introspected).toBe(0);
    expect(l1.closed).toBe(false);
    await plain.server.close();
    servers.splice(servers.indexOf(plain.server), 1);

    idp.introspection = false;
    const secret = await start({}, { clientSecret: STUB_CLIENT_SECRET, introspectSeconds: 0.2 });
    const l2 = await line(secret.base, "fay", fay);
    await pause(350);
    expect(idp.introspected).toBe(0);
    expect(l2.closed).toBe(false);
  });

  it("a person whose next token no longer carries a group is out of what it gave, and one who never comes back is after the set days", async () => {
    const clock = { t: Date.now() };
    const { server, base } = await start(
      { socketRecheckMs: 60_000, now: () => clock.t },
      { absentDays: 7 },
    );
    const root = await idp.token({ sub: "root", name: "Root" });
    const listed = async () =>
      (
        (await (
          await fetch(`${base}/api/workspaces/northwind/members?limit=200`, {
            headers: { authorization: `Bearer ${root}` },
          })
        ).json()) as { members: { id: string }[] }
      ).members.map((m) => m.id);
    const withGroup = await idp.token({ sub: "gil", name: "Gil", groups: ["acme-payments"] });
    expect(await me(base, withGroup)).toBe(200);
    expect(server.orgs.user("gil")?.teams).toEqual([{ teamId: "payments", role: "member" }]);
    expect(await listed()).toContain("gil");
    // Taken out of the group in the provider: the next token says so, and it is believed at once.
    const without = await idp.token({ sub: "gil", name: "Gil", groups: [] });
    expect(await me(base, without)).toBe(200);
    expect(server.orgs.user("gil")?.teams).toEqual([]);
    expect(await listed()).not.toContain("gil");

    // Hal is in by a group, then never shows a token again.
    const hal = await idp.token({ sub: "hal", name: "Hal", groups: ["acme-payments"] });
    expect(await me(base, hal)).toBe(200);
    expect(await listed()).toContain("hal");
    clock.t += 6 * 86_400_000;
    expect(server.sweepAbsent(true)).toBe(0);
    expect(await listed()).toContain("hal");
    clock.t += 2 * 86_400_000;
    // Root asked a moment ago, so only Hal is absent; root's own place is a file's anyway.
    expect(await me(base, root)).toBe(200);
    expect(server.sweepAbsent(true)).toBe(1);
    expect(server.orgs.user("hal")?.teams ?? []).toEqual([]);
    expect(await listed()).not.toContain("hal");
    expect(await listed()).toContain("root");
    const rows = server.governance.allRows("northwind").filter((r) => r.kind === "admin");
    expect(rows.some((r) => /^Hal showed no valid sign-in for 7 days/.test(r.note))).toBe(true);
    // He signs in again: his groups are read afresh and he is back.
    const back = await idp.token({ sub: "hal", name: "Hal", groups: ["acme-payments"] });
    expect(await me(base, back)).toBe(200);
    expect(await listed()).toContain("hal");
    // And gone again when he stays away again.
    clock.t += 8 * 86_400_000;
    expect(server.sweepAbsent(true)).toBe(1);
  });

  it("keeps everyone listed when the operator turns the rule off", async () => {
    const clock = { t: Date.now() };
    const { server, base } = await start({ now: () => clock.t }, { absentDays: 0 });
    const ivo = await idp.token({ sub: "ivo", name: "Ivo", groups: ["acme-payments"] });
    expect(await me(base, ivo)).toBe(200);
    clock.t += 400 * 86_400_000;
    expect(server.sweepAbsent(true)).toBe(0);
    expect(server.orgs.user("ivo")?.teams).toEqual([{ teamId: "payments", role: "member" }]);
  });
});
