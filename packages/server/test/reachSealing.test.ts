/**
 * What reach.ts keeps secret and for how long: a browser's push keys are sealed in the store
 * (rows stored before that are read and sealed on the next write and by `henosis keys
 * rotate`), a stop link in a mail sent before the sealing secret changed still works while
 * the previous secret is given, and signing out ends the device's subscription.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectorRegistry } from "../src/connectors.js";
import { KeyVault, Sealer } from "../src/keys.js";
import { STOP_PATH, stopToken } from "../src/noticeMail.js";
import { devicesDocOf, Reach, type ReachOptions } from "../src/reach.js";
import { applyRotation, countRotation, queueRotation } from "../src/sealing.js";
import { HenosisServer } from "../src/server.js";
import { FileStore } from "../src/store/index.js";
import { decryptPush, generateVapidKeys, makeSubscriptionKeys } from "../src/webpush.js";

const OLD = "the-old-sealing-secret-0001";
const NEW = "the-new-sealing-secret-0002";
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";

describe("push keys in the store", () => {
  const roots: string[] = [];
  const vapid = { ...generateVapidKeys(), subject: "mailto:ops@example.com" };
  const sent: { url: string; body: Buffer }[] = [];
  const dir = () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-reachseal-"));
    roots.push(root);
    return root;
  };
  const reach = (root: string, more: Partial<ReachOptions> = {}) =>
    new Reach({
      store: new FileStore(root),
      vapid,
      waiting: () => true,
      fetch: (async (input: unknown, init?: RequestInit) => {
        sent.push({ url: String(input), body: Buffer.from(init?.body as Uint8Array) });
        return new Response(null, { status: 201 });
      }) as typeof fetch,
      timers: false,
      ...more,
    });
  const stored = (root: string, userId = "ana") =>
    new FileStore(root).readDoc(devicesDocOf(userId)) as {
      devices: Record<string, unknown>[];
    };
  const raw = (root: string, userId = "ana") =>
    readFileSync(join(root, `${devicesDocOf(userId)}.json`), "utf8");

  afterEach(() => {
    sent.length = 0;
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it("seals what a browser gave, and a restarted server still sends with it", async () => {
    const root = dir();
    const sub = makeSubscriptionKeys();
    const r = reach(root, { sealer: new Sealer(NEW) });
    const device = r.saveDevice("ana", { platform: "web", endpoint: ENDPOINT, keys: sub.keys });
    const doc = stored(root).devices[0] as Record<string, unknown>;
    expect(doc.keys).toBeUndefined();
    expect(doc.sealedKeys).toMatchObject({ v: 1 });
    expect(raw(root)).not.toContain(sub.keys.auth);
    expect(raw(root)).not.toContain(sub.keys.p256dh);
    r.close();

    const again = reach(root, { sealer: new Sealer(NEW) });
    expect(again.view("ana").devices[0]).toMatchObject({ id: device.id, reachable: true });
    again.test("ana", device.id);
    await again.run();
    expect(sent).toHaveLength(1);
    const body = decryptPush(sent[0]?.body as Buffer, {
      privateKey: sub.privateKey,
      auth: sub.keys.auth,
    });
    expect(body.toString()).toContain("henosis");
    again.close();
  });

  it("reads a row stored before sealing and seals it on the next write", () => {
    const root = dir();
    const sub = makeSubscriptionKeys();
    // No sealer: the document is written the way it was before this change.
    const before = reach(root);
    const device = before.saveDevice("ana", {
      platform: "web",
      endpoint: ENDPOINT,
      keys: sub.keys,
    });
    before.close();
    expect((stored(root).devices[0] as { keys?: unknown }).keys).toEqual(sub.keys);

    const r = reach(root, { sealer: new Sealer(NEW) });
    expect(r.view("ana").devices[0]).toMatchObject({ id: device.id, reachable: true });
    // Reading alone writes nothing.
    expect(raw(root)).toContain(sub.keys.auth);
    r.setDevicePrefs("ana", device.id, { muted: ["mention"] });
    expect(raw(root)).not.toContain(sub.keys.auth);
    expect((stored(root).devices[0] as { sealedKeys?: unknown }).sealedKeys).toMatchObject({
      v: 1,
    });
    r.close();
  });

  it("seals again under the current secret on a rotation, and counts it", () => {
    const root = dir();
    const subs = [makeSubscriptionKeys(), makeSubscriptionKeys()];
    const old = reach(root, { sealer: new Sealer(OLD) });
    old.saveDevice("ana", { platform: "web", endpoint: ENDPOINT, keys: subs[0]?.keys });
    old.close();
    // Bo's row is from before sealing.
    const plain = reach(root);
    plain.saveDevice("bo", { platform: "web", endpoint: `${ENDPOINT}d`, keys: subs[1]?.keys });
    plain.close();
    const oldKid = (stored(root).devices[0] as { sealedKeys: { kid: string } }).sealedKeys.kid;

    const store = new FileStore(root);
    // The command's dry run counts both and writes nothing.
    expect(countRotation(store, { current: NEW, previous: OLD, source: "env" })).toMatchObject({
      previous: 2,
      current: 0,
      unreadable: 0,
    });
    expect(raw(root, "bo")).toContain(subs[1]?.keys.auth as string);

    const r = reach(root, { sealer: new Sealer(NEW, OLD), store });
    expect(r.view("ana").devices[0]?.reachable).toBe(true);
    expect(r.rotate(true)).toEqual({ current: 0, previous: 2, unreadable: 0, rotated: 0 });
    queueRotation(store);
    const count = applyRotation({
      store,
      vault: new KeyVault(store, NEW, OLD),
      connectors: new ConnectorRegistry({ store, secret: NEW, previousSecret: OLD }),
      devices: r,
      audit: () => {},
    });
    expect(count).toMatchObject({ rotated: 2, previous: 2, workspaces: 0 });
    const kid = (stored(root).devices[0] as { sealedKeys: { kid: string } }).sealedKeys.kid;
    expect(kid).toBe(Sealer.kidOf(NEW));
    expect(kid).not.toBe(oldKid);
    expect(raw(root, "bo")).not.toContain(subs[1]?.keys.auth as string);
    expect(r.rotate(true)).toEqual({ current: 2, previous: 0, unreadable: 0, rotated: 0 });
    r.close();

    // Without the previous secret everything still opens.
    const after = reach(root, { sealer: new Sealer(NEW) });
    expect(after.view("ana").devices[0]?.reachable).toBe(true);
    expect(after.view("bo").devices[0]?.reachable).toBe(true);
    after.close();
  });

  it("keeps a seal it cannot open as it was, and says the device cannot be reached", () => {
    const root = dir();
    const sub = makeSubscriptionKeys();
    const old = reach(root, { sealer: new Sealer(OLD) });
    const device = old.saveDevice("ana", { platform: "web", endpoint: ENDPOINT, keys: sub.keys });
    old.close();
    const sealedBefore = (stored(root).devices[0] as { sealedKeys: unknown }).sealedKeys;

    const lost = reach(root, { sealer: new Sealer(NEW) });
    expect(lost.view("ana").devices[0]).toMatchObject({ id: device.id, reachable: false });
    expect(lost.rotate(false)).toEqual({ current: 0, previous: 0, unreadable: 1, rotated: 0 });
    lost.setDevicePrefs("ana", device.id, { muted: ["mention"] });
    lost.close();
    expect((stored(root).devices[0] as { sealedKeys: unknown }).sealedKeys).toEqual(sealedBefore);

    // With the old secret given as the previous one it opens again.
    const back = reach(root, { sealer: new Sealer(NEW, OLD) });
    expect(back.view("ana").devices[0]?.reachable).toBe(true);
    back.close();
  });

  it("honours a stop link the previous secret signed while that secret is given", () => {
    const root = dir();
    const mail = {
      mail: { mailer: { send: async () => {} }, from: "Henosis <notices@example.com>" },
      appUrl: "https://app.example.com",
    };
    const oldLink = stopToken(OLD, "ana");
    const rotated = reach(root, { ...mail, secret: NEW, previousSecret: OLD });
    expect(rotated.stopMail(oldLink, false)).toBe("stopped");
    expect(rotated.view("ana").email.on).toBe(false);
    expect(rotated.stopMail(stopToken(NEW, "ana"), true)).toBe("resumed");
    // New mail is signed with the current secret.
    expect(rotated.stopUrl("ana")).toContain(stopToken(NEW, "ana"));
    expect(rotated.stopMail(stopToken("some-other-secret-entirely", "ana"), false)).toBeNull();
    rotated.close();

    // Once the previous secret is taken out, the old link is refused.
    const later = reach(root, { ...mail, secret: NEW });
    expect(later.stopMail(oldLink, false)).toBeNull();
    later.close();
  });
});

describe("the server's routes", () => {
  const roots: string[] = [];
  const servers: HenosisServer[] = [];
  const vapid = { ...generateVapidKeys(), subject: "mailto:ops@example.com" };
  const start = async (more: Record<string, unknown> = {}) => {
    const root = mkdtempSync(join(tmpdir(), "henosis-reachseal-server-"));
    roots.push(root);
    const server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      auth: { mode: "accounts", signup: "open" },
      vapid,
      keysSecret: NEW,
      keysSecretPrevious: OLD,
      ...more,
    });
    servers.push(server);
    return { root, base: `http://127.0.0.1:${await server.listen(0)}` };
  };
  const post = async (base: string, path: string, token: string | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as never };
  };
  const signUp = async (base: string, name: string) => {
    const res = await post(base, "/api/account/signup", null, {
      name,
      email: `${name.toLowerCase()}@example.com`,
      password: "a long enough password 1",
    });
    expect(res.status).toBe(201);
    return (res.body as { token: string }).token;
  };
  const signIn = async (base: string, name: string) =>
    (
      (
        await post(base, "/api/account/signin", null, {
          email: `${name.toLowerCase()}@example.com`,
          password: "a long enough password 1",
        })
      ).body as { token: string }
    ).token;
  const subscribe = async (base: string, token: string, path: string) => {
    const res = await post(base, "/api/push/subscribe", token, {
      platform: "web",
      endpoint: `https://fcm.googleapis.com/fcm/send/${path}`,
      keys: makeSubscriptionKeys().keys,
    });
    expect(res.status).toBe(200);
    return (res.body as { device: { id: string } }).device.id;
  };
  const devices = async (base: string, token: string) => {
    const res = await fetch(`${base}/api/push`, { headers: { authorization: `Bearer ${token}` } });
    return ((await res.json()) as { devices: { id: string }[] }).devices.map((d) => d.id);
  };

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it("signing out ends the subscription of the device it happened on, and no other", async () => {
    const { base } = await start();
    const laptop = await signUp(base, "Ana");
    const phone = await signIn(base, "Ana");
    const bo = await signUp(base, "Bo");
    const onLaptop = await subscribe(base, laptop, "laptop");
    const onPhone = await subscribe(base, phone, "phone");
    const bos = await subscribe(base, bo, "bo");
    expect(await devices(base, phone)).toEqual(expect.arrayContaining([onLaptop, onPhone]));

    // Another person's device id does nothing, and neither does a sign-out that names none.
    const spare = await signIn(base, "Ana");
    expect((await post(base, "/api/account/signout", spare, { deviceId: bos })).status).toBe(200);
    expect(await devices(base, bo)).toEqual([bos]);
    expect(await devices(base, phone)).toHaveLength(2);

    expect((await post(base, "/api/account/signout", laptop, { deviceId: onLaptop })).status).toBe(
      200,
    );
    expect(await devices(base, phone)).toEqual([onPhone]);
    // The session that signed out is ended: it reads nothing.
    expect(
      (await fetch(`${base}/api/push`, { headers: { authorization: `Bearer ${laptop}` } })).status,
    ).toBe(401);

    // Signing out everywhere ends every device of the person, and only theirs.
    const third = await signIn(base, "Ana");
    await subscribe(base, third, "third");
    expect((await post(base, "/api/account/signout-all", third)).status).toBe(200);
    const fresh = await signIn(base, "Ana");
    expect(await devices(base, fresh)).toEqual([]);
    expect(await devices(base, bo)).toEqual([bos]);
  });

  it("answers a stop link signed before the secret changed, and seals the keys it stores", async () => {
    const { base, root } = await start();
    const ana = await signUp(base, "Ana");
    const me = (await (
      await fetch(`${base}/api/account`, { headers: { authorization: `Bearer ${ana}` } })
    ).json()) as { account: { id: string } };
    const id = me.account.id;
    const old = await fetch(`${base}${STOP_PATH}?t=${encodeURIComponent(stopToken(OLD, id))}`);
    expect(old.status).toBe(200);
    const forged = await fetch(
      `${base}${STOP_PATH}?t=${encodeURIComponent(stopToken("neither-of-the-two-secrets", id))}`,
    );
    expect(forged.status).toBe(400);

    const sub = makeSubscriptionKeys();
    const res = await post(base, "/api/push/subscribe", ana, {
      platform: "web",
      endpoint: "https://fcm.googleapis.com/fcm/send/sealed",
      keys: sub.keys,
    });
    expect(res.status).toBe(200);
    const doc = readFileSync(join(root, `${devicesDocOf(id)}.json`), "utf8");
    expect(doc).toContain("sealedKeys");
    expect(doc).not.toContain(sub.keys.auth);
  });
});
