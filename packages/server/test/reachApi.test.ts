/**
 * Reaching a person on a server of workspaces, end to end over its own routes: who a push is
 * sent for and who gets none (a person outside the workspace, a person off a private
 * session's list), what the push says, that it is withdrawn when the thing is answered, and
 * that a person's devices, quiet hours and mail switch are theirs alone. The push service is
 * a function this test holds; each person's browser is a key pair it keeps.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultTools,
  type Model,
  type ModelRequest,
  type ModelResponse,
  ScriptedModel,
} from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NoticeEmail } from "../src/noticeMail.js";
import type { ReachView } from "../src/reach.js";
import { HenosisServer } from "../src/server.js";
import { decryptPush, generateVapidKeys, makeSubscriptionKeys } from "../src/webpush.js";
import { type Harness, harness, pause } from "./harness.js";

const P = "acme-main";
const SECRET = "ZEBRA-77";
const PRIVATE_TITLE_OF_CY = "Salary review";

/** Asks to deploy on the first turn, so every session parks at an approval a person votes on. */
const model: Model = {
  name: "probe-model",
  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (req.council) return new ScriptedModel().complete(req);
    if (req.transcript.length === 0)
      return {
        text: `Deploying, with ${SECRET} in mind.`,
        toolCalls: [
          { id: `d${req.turn}`, name: "deploy", args: { env: "prod" }, risk: "irreversible" },
        ],
        done: false,
      };
    return { text: "Done.", toolCalls: [], done: true };
  },
};

describe("push and mail on a server of workspaces", () => {
  let h: Harness;
  const vapid = { ...generateVapidKeys(), subject: "mailto:ops@example.com" };
  const pushed: { url: string; body: Buffer }[] = [];
  const mails: NoticeEmail[] = [];
  const browsers = new Map<string, ReturnType<typeof makeSubscriptionKeys>>();
  const deviceIds = new Map<string, string>();

  /** Every message the push service was handed for a person's browser, opened with its keys. */
  const pushes = (user: string): Record<string, unknown>[] => {
    const sub = browsers.get(user);
    if (!sub) return [];
    return pushed
      .filter((p) => p.url.endsWith(`/${user}`))
      .map(
        (p) =>
          JSON.parse(
            decryptPush(p.body, { privateKey: sub.privateKey, auth: sub.keys.auth }).toString(),
          ) as Record<string, unknown>,
      );
  };
  const until = async (pick: () => boolean, ms = 4000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !pick()) await pause(15);
    expect(pick()).toBe(true);
  };
  const subscribe = async (user: string) => {
    const sub = makeSubscriptionKeys();
    browsers.set(user, sub);
    const res = await h.call("POST", "/api/push/subscribe", user, {
      platform: "web",
      endpoint: `https://fcm.googleapis.com/fcm/send/${user}`,
      keys: sub.keys,
      label: `${user}'s browser`,
    });
    expect(res.status).toBe(200);
    deviceIds.set(user, (res.body as { device: { id: string } }).device.id);
  };
  const view = async (user: string) => (await h.call("GET", "/api/push", user)).body as ReachView;

  beforeAll(async () => {
    h = await harness(model, {
      vapid,
      pushFetch: (async (input: unknown, init?: RequestInit) => {
        pushed.push({ url: String(input), body: Buffer.from(init?.body as Uint8Array) });
        return new Response(null, { status: 201 });
      }) as typeof fetch,
      mail: {
        mailer: {
          send: async (email: NoticeEmail) => {
            mails.push(email);
          },
        },
        from: "Henosis <notices@example.com>",
      },
      appUrl: "https://app.example.com",
    });
    await h.workspace("Acme", "ana", ["bo", "cy", "dee"]);
    await h.workspace("Zeta", "zed");
    for (const user of ["ana", "bo", "cy", "dee", "zed"]) await subscribe(user);
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers nobody who is not signed in, and nobody about another person's devices", async () => {
    for (const [method, path, body] of [
      ["GET", "/api/push", undefined],
      ["POST", "/api/push/subscribe", { platform: "ios", token: "t" }],
      ["PUT", "/api/push/prefs", { email: false }],
      ["PUT", `/api/push/devices/${deviceIds.get("ana")}`, { muted: [] }],
      ["DELETE", `/api/push/devices/${deviceIds.get("ana")}`, undefined],
      ["POST", `/api/push/devices/${deviceIds.get("ana")}/test`, {}],
    ] as const)
      expect((await h.call(method, path, null, body)).status, `${method} ${path}`).toBe(401);

    const mine = await view("ana");
    expect(mine.push).toEqual({ on: true, publicKey: vapid.publicKey });
    expect(mine.devices.map((d) => [d.label, d.platform, d.reachable, d.lastReachedAt])).toEqual([
      ["ana's browser", "web", true, null],
    ]);
    // What a person is shown names no address and no key of the device.
    expect(JSON.stringify(mine)).not.toContain("fcm.googleapis.com");
    expect(JSON.stringify(mine)).not.toContain(browsers.get("ana")?.keys.auth);

    // Bo is in the same workspace, Zed in another: neither touches Ana's device.
    const ana = deviceIds.get("ana");
    for (const other of ["bo", "zed"]) {
      expect((await view(other)).devices.map((d) => d.id)).toEqual([deviceIds.get(other)]);
      expect((await h.call("DELETE", `/api/push/devices/${ana}`, other)).status).toBe(404);
      expect(
        (await h.call("PUT", `/api/push/devices/${ana}`, other, { muted: ["approval"] })).status,
      ).toBe(404);
      expect((await h.call("POST", `/api/push/devices/${ana}/test`, other, {})).status).toBe(404);
      // A device subscribes for the person signed in on it.
      expect(
        (
          await h.call("POST", "/api/push/subscribe", other, {
            userId: "ana",
            platform: "ios",
            token: "t",
          })
        ).status,
      ).toBe(403);
    }
    expect(h.server.reach.devices("ana")).toHaveLength(1);
    expect(h.server.reach.devices("ana")[0]?.muted).toEqual([]);
  });

  it("refuses to save an address that is not a browser push service's, and dials nothing for it", async () => {
    const { keys } = makeSubscriptionKeys();
    const before = pushed.length;
    for (const endpoint of [
      "https://hooks.internal.example/collect",
      "http://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1:8443/admin",
      "https://fcm.googleapis.com.evil.example/fcm/send/x",
    ]) {
      const res = await h.call("POST", "/api/push/subscribe", "bo", {
        platform: "web",
        endpoint,
        keys,
      });
      expect(res.status, endpoint).toBe(400);
      expect((res.body as { error: string }).error).toMatch(
        /only through the push services browsers use|https address/,
      );
    }
    expect((await view("bo")).devices).toHaveLength(1);
    expect(pushed).toHaveLength(before);
  });

  it("pushes an approval to the people who can vote on it and to nobody outside the session or the workspace", async () => {
    const ana = await h.join("ana", "Ana", P, "s-deploy", "Ship the invoice fix");
    const bo = await h.join("bo", "Bo", P, "s-deploy");
    expect(ana.errors()).toEqual([]);
    expect(bo.errors()).toEqual([]);
    ana.send({ type: "directive", input: { text: "Deploy it", mode: "steer" } });
    const asked = await ana.waitKind("approval.requested");
    await until(() => pushes("ana").length >= 1 && pushes("bo").length >= 1);
    const told = pushes("ana").find((p) => p.kind === "approval");
    expect(told).toMatchObject({
      v: 1,
      type: "notice",
      kind: "approval",
      tag: `approval:${asked.payload.approvalId}`,
      title: "Ana's agent wants to deploy to prod.",
      body: "Ship the invoice fix",
      route: `#/p/${P}/s/s-deploy`,
      link: `henosis://p/${P}/s/s-deploy`,
    });
    // What the agent said and thought is not in the notice.
    expect(JSON.stringify(pushes("ana"))).not.toContain(SECRET);
    expect(pushes("bo").filter((p) => p.kind === "approval")).toHaveLength(1);
    // Cy and Dee are in the workspace but not in the session; Zed is in another workspace.
    await pause(120);
    for (const other of ["cy", "dee", "zed"]) expect(pushes(other), other).toEqual([]);
    expect((await view("ana")).devices[0]?.lastReachedAt).toBeGreaterThan(0);
    // Nobody here has a proven address (a dev-mode name proves nothing): no mail is queued.
    expect(mails).toEqual([]);
    expect(h.server.reach.pending().filter((j) => j.type === "mail")).toEqual([]);

    // Ana answers it: the notice Bo's browser shows is withdrawn.
    ana.send({ type: "vote", approvalId: asked.payload.approvalId, vote: "deny" });
    await until(() => pushes("bo").some((p) => p.type === "withdraw"));
    expect(pushes("bo").find((p) => p.type === "withdraw")).toMatchObject({
      type: "withdraw",
      tag: `approval:${asked.payload.approvalId}`,
    });
  });

  it("tells a person nothing more of a workspace they were taken out of", async () => {
    const ana = await h.join("ana", "Ana", P, "s-second", "Second deploy");
    await h.join("bo", "Bo", P, "s-second");
    expect((await h.call("DELETE", "/api/workspaces/acme/members/bo", "ana")).status).toBe(200);
    const before = pushes("bo").length;
    ana.send({ type: "directive", input: { text: "Deploy it again", mode: "steer" } });
    const asked = await ana.waitKind("approval.requested");
    await until(() => pushes("ana").some((p) => p.tag === `approval:${asked.payload.approvalId}`));
    await pause(120);
    expect(
      pushes("bo")
        .slice(before)
        .filter((p) => p.type === "notice"),
    ).toEqual([]);
    expect(h.server.reach.pending().filter((j) => j.userId === "bo" && j.type === "push")).toEqual(
      [],
    );
    // His device is still his own: it is a person's, not a workspace's.
    expect((await view("bo")).devices).toHaveLength(1);
  });

  it("sends a private session's notice only to its list, and says nothing of the session in it", async () => {
    const S = "cy-secret";
    const privacy = (user: string, body: unknown) =>
      h.call("PUT", `/api/projects/${P}/sessions/${S}/privacy`, user, body);
    expect((await privacy("cy", { private: true })).status).toBe(200);
    const cy = await h.join("cy", "Cy", P, S, PRIVATE_TITLE_OF_CY);
    expect(cy.errors()).toEqual([]);
    cy.send({ type: "directive", input: { text: "Deploy the salary bands", mode: "steer" } });
    const asked = await cy.waitKind("approval.requested");
    await until(() => pushes("cy").length >= 1);
    expect(pushes("cy")[0]).toMatchObject({
      type: "notice",
      tag: `approval:${asked.payload.approvalId}`,
      title: "Cy's agent wants your approval in a private session.",
      body: "A private session",
    });
    const before = { ana: pushes("ana").length, dee: pushes("dee").length };

    // Dee is put on the list: she is told once, by name, and not what the session is.
    expect((await privacy("cy", { shared: ["dee"] })).status).toBe(200);
    await until(() => pushes("dee").length > before.dee);
    const invite = pushes("dee").pop();
    expect(invite).toMatchObject({
      type: "notice",
      kind: "mention",
      tag: `invite:${S}:dee`,
      // The harness signs people in by id alone, so the id is the name the server knows.
      title: "cy invited you to a private session.",
      route: `#/p/${P}/s/${S}`,
    });
    // Saved again with the same list, nobody is told again.
    expect((await privacy("cy", { shared: ["dee"] })).status).toBe(200);
    await pause(120);
    expect(pushes("dee").filter((p) => p.tag === `invite:${S}:dee`)).toHaveLength(1);
    // The admin of the workspace is not on the list and hears nothing; nor does anyone else.
    expect(pushes("ana")).toHaveLength(before.ana);
    expect(pushes("zed")).toEqual([]);
    for (const user of ["ana", "bo", "cy", "dee", "zed"]) {
      const all = JSON.stringify(pushes(user));
      expect(all, user).not.toContain(PRIVATE_TITLE_OF_CY);
      expect(all, user).not.toContain("salary");
      expect(all, user).not.toContain(SECRET);
    }

    // Taken off the list again: the invitation leaves her inbox and her screen.
    expect((await privacy("cy", { shared: [] })).status).toBe(200);
    await until(() =>
      pushes("dee").some((p) => p.type === "withdraw" && p.tag === `invite:${S}:dee`),
    );
    expect(h.server.notifier.list("dee").some((n) => n.tag === `invite:${S}:dee`)).toBe(false);
  });

  it("keeps quiet hours and the mail switch per person, and refuses a time that is not one", async () => {
    const quiet = { on: true, start: "22:00", end: "07:00", tz: "Europe/Berlin" };
    const set = await h.call("PUT", "/api/push/prefs", "dee", { quiet });
    expect(set.status).toBe(200);
    expect((set.body as ReachView).quiet).toEqual(quiet);
    expect((await view("dee")).quiet).toEqual(quiet);
    expect((await view("ana")).quiet.on).toBe(false);
    const bad = await h.call("PUT", "/api/push/prefs", "dee", { quiet: { start: "nine" } });
    expect(bad.status).toBe(400);
    expect((bad.body as { error: string }).error).toMatch(/hours and minutes/);
    expect((await h.call("PUT", "/api/push/prefs", "dee", { email: "x" })).status).toBe(400);
    expect((await view("dee")).quiet).toEqual(quiet);
    // What a device mutes is that device's.
    const id = deviceIds.get("dee");
    const muted = await h.call("PUT", `/api/push/devices/${id}`, "dee", {
      muted: ["plan"],
      pausedUntil: null,
    });
    expect((muted.body as ReachView).devices[0]?.muted).toEqual(["plan"]);
  });

  it("sends a test notice to the asker's own device and takes a device off the list", async () => {
    const id = deviceIds.get("zed");
    const before = pushes("zed").length;
    expect((await h.call("POST", `/api/push/devices/${id}/test`, "zed", {})).status).toBe(202);
    await until(() => pushes("zed").length > before);
    expect(pushes("zed").pop()).toMatchObject({ title: "Henosis can reach this device." });
    const gone = await h.call("DELETE", `/api/push/devices/${id}`, "zed");
    expect(gone.status).toBe(200);
    expect((gone.body as ReachView).devices).toEqual([]);
    expect((await h.call("DELETE", `/api/push/devices/${id}`, "zed")).status).toBe(404);
    expect((await h.call("POST", `/api/push/devices/${id}/test`, "zed", {})).status).toBe(404);
  });

  it("follows a mail's stop link with no sign-in, and changes nothing for a link it did not sign", async () => {
    const raw = (path: string, method = "GET") =>
      fetch(`${h.base}${path}`, { method }).then(async (r) => ({
        status: r.status,
        type: r.headers.get("content-type") ?? "",
        text: await r.text(),
      }));
    const stop = new URL(h.server.reach.stopUrl("ana") ?? "");
    expect(stop.origin).toBe("https://app.example.com");
    const path = `${stop.pathname}${stop.search}`;
    // No token, a made-up token, another person's id under Ana's signature.
    const token = stop.searchParams.get("t") ?? "";
    const forged = `${Buffer.from("bo").toString("base64url")}.${token.split(".")[1]}`;
    for (const t of ["", "abc.def", forged]) {
      const res = await raw(`/api/push/mail/stop?t=${encodeURIComponent(t)}`);
      expect(res.status).toBe(400);
      expect(res.text).toContain("Nothing was changed");
    }
    expect((await view("ana")).email.on).toBe(true);
    expect((await view("bo")).email.on).toBe(true);

    const stopped = await raw(path);
    expect(stopped.status).toBe(200);
    expect(stopped.type).toMatch(/text\/html/);
    expect(stopped.text).toContain("Emails are off");
    expect((await view("ana")).email.on).toBe(false);
    expect((await view("bo")).email.on).toBe(true);
    // A mail client's own unsubscribe button posts to the same address.
    expect((await raw(path, "POST")).text).toContain("Emails are off");
    // The page's button turns them on again, with the same token and nothing else.
    const resumed = await raw(`${path}&resume=1`, "POST");
    expect(resumed.text).toContain("Emails are on");
    expect((await view("ana")).email.on).toBe(true);
    expect((await raw(path, "DELETE")).status).toBe(405);
  });
});

describe("mail to a built-in account", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;
  const mails: NoticeEmail[] = [];
  const noticeMails = () => mails.filter((m) => !/code/i.test(m.subject));
  const call = async (method: string, path: string, token: string | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as never };
  };
  const mention = (userId: string, n: number) =>
    server.notifier.notify(userId, {
      kind: "mention",
      who: "Bo",
      verb: "mentioned you in",
      what: "#general",
      body: "can you look at the invoice run",
      link: "henosis://c/acme/g1",
      tag: `mention:m${n}`,
    });
  const settled = async () => {
    await pause(60);
    await server.reach.run();
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-reach-accounts-"));
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      keysSecret: "a-test-secret-of-enough-length",
      envKey: false,
      auth: { mode: "accounts", signup: "open" },
      mail: {
        mailer: {
          send: async (email: NoticeEmail) => {
            mails.push(email);
          },
        },
        from: "Henosis <notices@example.com>",
      },
      appUrl: "https://app.example.com/app",
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  });
  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("mails nothing to an address until the mailed code proved it, then mails what waits, until the stop link is followed", async () => {
    const up = await call("POST", "/api/account/signup", null, {
      name: "Ana",
      email: "ana@acme.test",
      password: "correct horse battery",
    });
    expect(up.status).toBe(201);
    const { token, account } = up.body as { token: string; account: { id: string } };
    // The code went out; the address is not proven by having been typed.
    expect(mails.map((m) => m.subject)).toEqual(["Your Henosis code"]);
    expect(((await call("GET", "/api/push", token)).body as ReachView).email).toEqual({
      available: true,
      address: null,
      on: true,
    });
    mention(account.id, 1);
    await settled();
    expect(noticeMails()).toEqual([]);
    expect(server.reach.pending()).toEqual([]);

    const code = mails[0]?.text.match(/\b(\d{6})\b/)?.[1] ?? "";
    expect((await call("POST", "/api/account/verify", token, { code })).status).toBe(200);
    expect(((await call("GET", "/api/push", token)).body as ReachView).email.address).toBe(
      "ana@acme.test",
    );
    mention(account.id, 2);
    await settled();
    expect(noticeMails()).toHaveLength(1);
    const mail = noticeMails()[0] as NoticeEmail;
    expect(mail.to).toEqual(["ana@acme.test"]);
    expect(mail.subject).toBe("Bo mentioned you in #general");
    expect(mail.text).toContain("Open it: https://app.example.com/app/#/c/acme/g1");
    // What was written in the chat is not in the mail.
    expect(`${mail.text}${mail.html}`).not.toContain("invoice run");

    // The stop link, followed with no sign-in at all.
    const stop = mail.text.match(/Stop these emails: (\S+)/)?.[1] ?? "";
    const path = stop.replace("https://app.example.com", "");
    expect(path).toMatch(/^\/api\/push\/mail\/stop\?t=/);
    const page = await fetch(`${base}${path}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Emails are off");
    expect(((await call("GET", "/api/push", token)).body as ReachView).email.on).toBe(false);
    mention(account.id, 3);
    await settled();
    expect(noticeMails()).toHaveLength(1);
    // She turns it on again in Settings: the next thing is mailed, fifteen minutes on at most.
    expect((await call("PUT", "/api/push/prefs", token, { email: true })).status).toBe(200);
    mention(account.id, 4);
    await settled();
    expect(server.reach.pending().map((j) => [j.type, j.tag])).toEqual([["mail", "mention:m4"]]);
    // Nobody reads another person's push settings with no token.
    expect((await call("GET", "/api/push", null)).status).toBe(401);
  });
});
