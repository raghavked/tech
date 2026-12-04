/**
 * Reaching a person when the app is closed (reach.ts, reachRules.ts, noticeMail.ts): what is
 * sent and what is not, quiet hours, the queue (it survives a restart, tries again later and
 * gives up after a day), one notice per thing, the mail and its throttle, and the stop link.
 * The push service is a function the test holds; the clock is a number the test moves.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newDb } from "pg-mem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type NoticeEmail,
  readStopToken,
  renderNoticeMail,
  stopPage,
  stopToken,
} from "../src/noticeMail.js";
import type { Notification, NotificationKind } from "../src/notify.js";
import { devicesDocOf, QUEUE_DOC, Reach, ReachError, type ReachOptions } from "../src/reach.js";
import {
  countsOf,
  GIVE_UP_MS,
  MAIL_AFTER_MS,
  MAIL_EVERY_MS,
  NO_QUIET,
  noticeText,
  outcomeOf,
  parseQuiet,
  quietEnd,
  retryIn,
  SUMMARY_TAG,
  summaryOf,
  waitsOn,
} from "../src/reachRules.js";
import {
  FileStore,
  type LiveStore,
  MirrorStore,
  type PgPool,
  PostgresStore,
} from "../src/store/index.js";
import {
  decryptPush,
  generateVapidKeys,
  makeSubscriptionKeys,
  verifyVapid,
} from "../src/webpush.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Monday 5 January 2026, 12:00 UTC. */
const NOON = Date.UTC(2026, 0, 5, 12, 0, 0);

let seq = 0;
function notice(
  userId: string,
  kind: NotificationKind,
  tag: string,
  more: Partial<Notification> = {},
): Notification {
  seq += 1;
  const who = more.who ?? "Bo's agent";
  const verb = more.verb ?? "wants to";
  const what = more.what ?? "run pnpm test.";
  return {
    id: `n${seq}`,
    userId,
    kind,
    who,
    verb,
    what,
    title: `${who} ${verb} ${what}`,
    body: "Invoice PDF · You can approve, Ana",
    link: "henosis://p/billing/s/s1",
    route: "#/p/billing/s/s1",
    tag,
    at: NOON,
    read: false,
    ...more,
  };
}

describe("what reaches a person, and what stays in the inbox", () => {
  it("sends only the things that wait on that person", () => {
    const yes: [NotificationKind, string][] = [
      ["approval", "approval:a1"],
      ["plan", "plan:p1"],
      ["handoff", "handoff:h1"],
      ["question", "question:q1"],
      ["mention", "mention:m1"],
    ];
    for (const [kind, tag] of yes) expect(waitsOn({ kind, tag }), tag).toBe(true);
    // Progress, a finished turn, what is raised to leads, and a reminder of a thing already told.
    const no: [NotificationKind, string][] = [
      ["done", "done:s1:3"],
      ["blocked", "stopped:s1:3"],
      ["blocked", "blocked:s1:src/a.ts"],
      ["joined", "joined:s1:bo"],
      ["contention", "contention:c1"],
      ["search", "search:x"],
      ["skill", "skill:k1"],
      ["benchmark", "benchmark:b1"],
      ["answer", "answer:q1"],
      ["followup", "followup:approval:s1:c1"],
      // An admin is told a private session was taken over: it is news, not a thing to answer.
      ["mention", "takeover:acme:s9"],
      // A spend warning, and a limit told to the admins: only the stopped person's is marked.
      ["blocked", "spend:acme:2026-01-05|workspace|warn"],
      ["blocked", "spend:acme:2026-01-05|workspace|over"],
      ["blocked", "network:acme:example.com"],
    ];
    for (const [kind, tag] of no) expect(waitsOn({ kind, tag }), tag).toBe(false);
    // The two a caller marks: a limit that stopped this person's session, a private invitation.
    expect(
      waitsOn({ kind: "blocked", tag: "spend:acme:2026-01-05|workspace|over", waits: true }),
    ).toBe(true);
    expect(waitsOn({ kind: "mention", tag: "invite:s9:bo", waits: true })).toBe(true);
  });

  it("says who, verb, what and where, and never the free text beside it", () => {
    const approval = notice("ana", "approval", "approval:a1", { needsYou: 2 });
    expect(noticeText(approval, false)).toEqual({
      kind: "approval",
      tag: "approval:a1",
      title: "Bo's agent wants to run pnpm test.",
      body: "Invoice PDF",
      route: "#/p/billing/s/s1",
      link: "henosis://p/billing/s/s1",
      needsYou: 2,
      at: NOON,
    });
    // A mention's body is what somebody wrote in a chat: it does not leave the server.
    const mention = notice("ana", "mention", "mention:m1", {
      who: "Cy",
      verb: "mentioned you in",
      what: "#payments",
      body: "the card key is sk_live_123, can you rotate it",
      link: "henosis://c/acme/g1",
      route: "#/c/acme/g1",
    });
    const said = noticeText(mention, false);
    expect(said.title).toBe("Cy mentioned you in #payments");
    expect(said.body).toBe("");
    expect(JSON.stringify(said)).not.toContain("sk_live");
    // A guard's reason is free text too; the session's title is all the body keeps.
    const held = notice("ana", "approval", "approval:a2", {
      body: "Invoice PDF · the address is not on the allowed list",
    });
    expect(noticeText(held, false).body).toBe("Invoice PDF");
  });

  it("says nothing of a private session but that something waits in one", () => {
    const n = notice("bo", "approval", "approval:a1", {
      who: "Cy's agent",
      what: "write notes/salary.md.",
      code: "notes/salary.md",
      body: "Salary review · You can approve, Bo",
    });
    const said = noticeText(n, true);
    expect(said.title).toBe("Cy's agent wants your approval in a private session.");
    expect(said.body).toBe("A private session");
    expect(JSON.stringify(said)).not.toMatch(/salary/i);
    expect(noticeText(notice("bo", "plan", "plan:p1", { who: "Cy's agent" }), true).title).toBe(
      "Cy's agent proposes a plan in a private session.",
    );
    expect(noticeText(notice("bo", "handoff", "handoff:h1", { who: "Cy" }), true).title).toBe(
      "Cy offers you the baton in a private session.",
    );
    // The invitation is already a sentence that names nothing of the session.
    const invite = notice("bo", "mention", "invite:s9:bo", {
      who: "Cy",
      verb: "invited you to",
      what: "a private session.",
      waits: true,
    });
    expect(noticeText(invite, true).title).toBe("Cy invited you to a private session.");
  });
});

describe("quiet hours", () => {
  const berlin = { on: true, start: "22:00", end: "07:00", tz: "Europe/Berlin" };

  it("is off by default and never quiet while off", () => {
    expect(NO_QUIET.on).toBe(false);
    expect(quietEnd(NO_QUIET, NOON)).toBeNull();
    expect(quietEnd({ ...berlin, on: false }, Date.UTC(2026, 0, 5, 23, 0))).toBeNull();
  });

  it("is counted in the person's own time zone, across midnight, to the minute", () => {
    // 22:30 in Berlin in winter is 21:30 UTC; the hours end at 07:00 Berlin, 06:00 UTC.
    expect(quietEnd(berlin, Date.UTC(2026, 0, 5, 21, 30, 20))).toBe(Date.UTC(2026, 0, 6, 6, 0));
    // After midnight there, still quiet, same end.
    expect(quietEnd(berlin, Date.UTC(2026, 0, 6, 2, 0))).toBe(Date.UTC(2026, 0, 6, 6, 0));
    // The first minute is quiet, the minute of the end is not, and noon is not.
    expect(quietEnd(berlin, Date.UTC(2026, 0, 5, 21, 0))).toBe(Date.UTC(2026, 0, 6, 6, 0));
    expect(quietEnd(berlin, Date.UTC(2026, 0, 6, 6, 0))).toBeNull();
    expect(quietEnd(berlin, Date.UTC(2026, 0, 5, 20, 59))).toBeNull();
    expect(quietEnd(berlin, NOON)).toBeNull();
    // The same clock times somewhere else are other moments.
    const tokyo = { ...berlin, tz: "Asia/Tokyo" };
    expect(quietEnd(tokyo, Date.UTC(2026, 0, 5, 12, 30))).toBeNull();
    expect(quietEnd(tokyo, Date.UTC(2026, 0, 5, 23, 0))).toBeNull();
    expect(quietEnd(tokyo, Date.UTC(2026, 0, 5, 14, 0))).toBe(Date.UTC(2026, 0, 5, 22, 0));
    // A window inside one day.
    const lunch = { on: true, start: "12:00", end: "13:30", tz: "UTC" };
    expect(quietEnd(lunch, NOON + 10 * MIN)).toBe(NOON + 90 * MIN);
    expect(quietEnd(lunch, NOON + 90 * MIN)).toBeNull();
  });

  it("takes a start, an end and a time zone, and says what is wrong otherwise", () => {
    expect(parseQuiet(berlin, NO_QUIET)).toEqual(berlin);
    expect(parseQuiet({ on: true }, berlin)).toEqual(berlin);
    expect(parseQuiet({ ...berlin, start: "25:00" }, NO_QUIET)).toMatch(/22:00/);
    expect(parseQuiet({ ...berlin, end: "7" }, NO_QUIET)).toMatch(/hours and minutes/);
    expect(parseQuiet({ ...berlin, tz: "Mars/Olympus" }, NO_QUIET)).toMatch(/time zone/);
    expect(parseQuiet({ ...berlin, end: "22:00" }, NO_QUIET)).toMatch(/differ/);
    expect(parseQuiet("22:00", NO_QUIET)).toMatch(/start, an end/);
  });

  it("tells a held batch as one sentence and its counts", () => {
    const items = [
      noticeText(notice("ana", "approval", "approval:a1"), false),
      noticeText(notice("ana", "approval", "approval:a2", { needsYou: 3 }), false),
      noticeText(notice("ana", "mention", "mention:m1"), false),
      noticeText(notice("ana", "plan", "plan:p1"), false),
    ];
    expect(countsOf(items)).toBe("2 approvals, 1 mention, 1 plan to rate");
    expect(summaryOf(items, NOON)).toMatchObject({
      tag: SUMMARY_TAG,
      title: "4 things wait on you.",
      body: "2 approvals, 1 mention, 1 plan to rate",
      route: "#/inbox",
      needsYou: 3,
    });
  });
});

describe("retrying", () => {
  it("waits 30 seconds, then twice as long each time, an hour at most", () => {
    expect([1, 2, 3, 4, 5, 8, 20].map(retryIn)).toEqual([
      30_000,
      60_000,
      120_000,
      240_000,
      480_000,
      HOUR,
      HOUR,
    ]);
    expect(GIVE_UP_MS).toBe(24 * HOUR);
  });

  it("reads a push service's answer", () => {
    expect([200, 201, 202, 204].map(outcomeOf)).toEqual(["sent", "sent", "sent", "sent"]);
    expect([404, 410].map(outcomeOf)).toEqual(["gone", "gone"]);
    expect([408, 429, 500, 502, 503].map(outcomeOf)).toEqual(Array(5).fill("retry"));
    // A redirect is not followed, and a refusal is not asked again.
    expect([301, 307, 400, 401, 403, 413].map(outcomeOf)).toEqual(Array(6).fill("refused"));
  });
});

describe("the queue and the devices", () => {
  let root: string;
  let clock: number;
  let waiting: Set<string>;
  /** Every request the stand-in push service got, and what it answers next. */
  let calls: { url: string; headers: Record<string, string>; body: Buffer }[];
  let answer: (url: string) => number | Promise<number>;
  let mails: NoticeEmail[];
  let mailFails: boolean;
  let logs: string[];
  const vapid = { ...generateVapidKeys(), subject: "mailto:ops@example.com" };
  const fetchStub = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      ),
      body: Buffer.from(init?.body as Uint8Array),
    });
    return new Response(null, { status: await answer(url) });
  }) as typeof fetch;

  const reach = (more: Partial<ReachOptions> = {}) =>
    new Reach({
      store: new FileStore(root),
      vapid,
      waiting: (userId, tag) => waiting.has(`${userId}|${tag}`),
      fetch: fetchStub,
      now: () => clock,
      log: (l) => logs.push(l),
      timers: false,
      ...more,
    });
  const mailer = {
    send: async (email: NoticeEmail) => {
      if (mailFails) throw new Error("smtp is down");
      mails.push(email);
    },
  };
  const withMail = (more: Partial<ReachOptions> = {}) =>
    reach({
      mail: { mailer, from: "Henosis <notices@example.com>" },
      appUrl: "https://app.example.com/app/",
      secret: "a-test-secret-of-enough-length",
      emailOf: (userId) => (userId === "ana" ? "ana@example.com" : null),
      ...more,
    });

  /** A browser subscribes: the test keeps the private key a real browser would keep. */
  const browser = (r: Reach, userId: string, path = "abc", host = "fcm.googleapis.com") => {
    const sub = makeSubscriptionKeys();
    const device = r.saveDevice(userId, {
      platform: "web",
      endpoint: `https://${host}/fcm/send/${path}`,
      keys: sub.keys,
      label: "Chrome on macOS",
    });
    return { device, sub };
  };
  /** File a notice as the inbox would: it waits unread until the test says otherwise. */
  const file = (r: Reach, n: Notification) => {
    waiting.add(`${n.userId}|${n.tag}`);
    r.filed(n);
  };
  const settle = (r: Reach, n: Notification) => {
    waiting.delete(`${n.userId}|${n.tag}`);
    r.gone(n.userId, n);
  };
  const open = (i: number, sub: ReturnType<typeof makeSubscriptionKeys>) =>
    JSON.parse(
      decryptPush(calls[i]?.body ?? Buffer.alloc(0), {
        privateKey: sub.privateKey,
        auth: sub.keys.auth,
      }).toString("utf8"),
    ) as Record<string, unknown>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "henosis-reach-"));
    clock = NOON;
    waiting = new Set();
    calls = [];
    mails = [];
    mailFails = false;
    logs = [];
    answer = () => 201;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("sends an approval to each of the person's devices, encrypted for it and signed as the server", async () => {
    const r = reach();
    const one = browser(r, "ana", "one");
    const two = browser(r, "ana", "two", "updates.push.services.mozilla.com");
    browser(r, "bo", "bo");
    file(r, notice("ana", "approval", "approval:a1", { needsYou: 1 }));
    // Nothing is sent from the call that filed it: it is a job until the queue runs.
    expect(calls).toHaveLength(0);
    expect(r.pending().map((j) => [j.type, j.userId, j.tag])).toEqual([
      ["push", "ana", "approval:a1"],
      ["push", "ana", "approval:a1"],
    ]);
    await r.run();
    expect(calls.map((c) => c.url).sort()).toEqual([
      "https://fcm.googleapis.com/fcm/send/one",
      "https://updates.push.services.mozilla.com/fcm/send/two",
    ]);
    const first = calls.findIndex((c) => c.url.endsWith("/one"));
    expect(open(first, one.sub)).toEqual({
      v: 1,
      type: "notice",
      kind: "approval",
      tag: "approval:a1",
      title: "Bo's agent wants to run pnpm test.",
      body: "Invoice PDF",
      route: "#/p/billing/s/s1",
      link: "henosis://p/billing/s/s1",
      needsYou: 1,
      at: NOON,
    });
    // The other device's keys do not open this one's message.
    expect(() => open(first, two.sub)).toThrow();
    const h = calls[first]?.headers ?? {};
    expect(h["content-encoding"]).toBe("aes128gcm");
    expect(h.ttl).toBe("86400");
    expect(h.urgency).toBe("high");
    expect(h.topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(verifyVapid(h.authorization ?? "")).toMatchObject({
      aud: "https://fcm.googleapis.com",
      sub: "mailto:ops@example.com",
      publicKey: vapid.publicKey,
    });
    expect(r.pending()).toEqual([]);
    expect(r.view("ana").devices.map((d) => [d.label, d.lastReachedAt, d.reachable])).toEqual([
      ["Chrome on macOS", NOON, true],
      ["Chrome on macOS", NOON, true],
    ]);
    expect(r.view("bo").devices[0]?.lastReachedAt).toBeNull();
  });

  it("sends nothing for routine progress", async () => {
    const r = reach();
    browser(r, "ana");
    file(r, notice("ana", "done", "done:s1:4", { verb: "finished", what: "the tests." }));
    file(r, notice("ana", "joined", "joined:s1:bo"));
    file(r, notice("ana", "followup", "followup:approval:s1:c1"));
    expect(r.pending()).toEqual([]);
    await r.run();
    expect(calls).toEqual([]);
  });

  it("never holds up the call that files a notice, whatever the push service does", async () => {
    const r = reach();
    browser(r, "ana");
    let release: (status: number) => void = () => {};
    answer = () => new Promise<number>((resolve) => (release = resolve));
    const started = Date.now();
    file(r, notice("ana", "approval", "approval:a1"));
    const running = r.run();
    while (calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
    // The service was asked and has not answered; a second notice is filed at once all the same.
    file(r, notice("ana", "plan", "plan:p1"));
    expect(Date.now() - started).toBeLessThan(200);
    expect(r.pending().map((j) => j.tag)).toEqual(["approval:a1", "plan:p1"]);
    release(201);
    answer = () => 201;
    await running;
    await r.run();
    expect(calls).toHaveLength(2);
    expect(r.pending()).toEqual([]);
  });

  it("tries a failed send again later, each time later, and gives it up after a day", async () => {
    const r = reach();
    browser(r, "ana");
    answer = () => 503;
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    expect(calls).toHaveLength(1);
    expect(r.pending()[0]).toMatchObject({ attempts: 1, nextAt: NOON + 30_000 });
    // Not due yet: nothing is asked.
    clock = NOON + 29_000;
    await r.run();
    expect(calls).toHaveLength(1);
    clock = NOON + 30_000;
    await r.run();
    expect(calls).toHaveLength(2);
    expect(r.pending()[0]).toMatchObject({ attempts: 2, nextAt: NOON + 30_000 + 60_000 });
    // A push service that does not answer at all is tried again the same way.
    answer = () => Promise.reject(new Error("connect ECONNREFUSED"));
    clock = NOON + 2 * MIN;
    await r.run();
    expect(r.pending()[0]).toMatchObject({ attempts: 3 });
    expect(logs.join("\n")).toMatch(/did not answer/);
    // It keeps trying, never more than an hour apart, until a day has passed.
    answer = () => 503;
    for (let i = 0; i < 40 && r.pending().length > 0; i++) {
      clock = Math.max(clock, r.pending()[0]?.nextAt ?? clock);
      if (clock - NOON >= GIVE_UP_MS) break;
      await r.run();
    }
    expect(r.pending()).toHaveLength(1);
    expect(clock - NOON).toBeGreaterThanOrEqual(GIVE_UP_MS);
    const before = calls.length;
    await r.run();
    expect(r.pending()).toEqual([]);
    expect(calls).toHaveLength(before);
    expect(logs.join("\n")).toMatch(/gave up on 1/);
    // The device is still the person's: a later thing is sent to it.
    answer = () => 201;
    file(r, notice("ana", "approval", "approval:a2"));
    await r.run();
    expect(calls).toHaveLength(before + 1);
  });

  it("waits as long as the push service asks when that is longer", async () => {
    const r = reach({
      fetch: (async () =>
        new Response(null, { status: 429, headers: { "retry-after": "300" } })) as typeof fetch,
    });
    browser(r, "ana");
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    expect(r.pending()[0]?.nextAt).toBe(NOON + 300_000);
  });

  it("keeps the queue and the devices across a restart", async () => {
    const r = reach();
    const { sub } = browser(r, "ana");
    answer = () => 500;
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    r.close();
    // The documents are in the store: the queue, and one per person under a hashed name.
    const store = new FileStore(root);
    expect((store.readDoc(QUEUE_DOC) as { jobs: unknown[] }).jobs).toHaveLength(1);
    expect(store.readDoc(devicesDocOf("ana"))).toMatchObject({ userId: "ana" });
    expect(devicesDocOf("ana@example.com")).toMatch(/^devices-[0-9a-f]{40}$/);

    const again = reach();
    expect(again.devices("ana")).toHaveLength(1);
    expect(again.pending()).toHaveLength(1);
    answer = () => 201;
    clock = NOON + MIN;
    await again.run();
    expect(open(calls.length - 1, sub)).toMatchObject({ type: "notice", tag: "approval:a1" });
    expect(again.pending()).toEqual([]);
    again.close();
    expect(reach().pending()).toEqual([]);
  });

  it("removes a subscription the push service says is gone, and keeps one it only refused", async () => {
    const r = reach();
    const gone = browser(r, "ana", "gone");
    const kept = browser(r, "ana", "kept");
    const forbidden = browser(r, "ana", "forbidden");
    answer = (url) => (url.endsWith("/gone") ? 410 : url.endsWith("/forbidden") ? 403 : 201);
    file(r, notice("ana", "approval", "approval:a1"));
    file(r, notice("ana", "plan", "plan:p1"));
    await r.run();
    expect(
      r
        .devices("ana")
        .map((d) => d.id)
        .sort(),
    ).toEqual([kept.device.id, forbidden.device.id].sort());
    expect(r.devices("ana").some((d) => d.id === gone.device.id)).toBe(false);
    // Nothing is left queued for the device that is gone, or for the notice that was refused.
    expect(r.pending()).toEqual([]);
    expect(r.view("ana").devices.find((d) => d.id === forbidden.device.id)?.refused).toBe(true);
    expect(logs.join("\n")).toMatch(/is gone; the device was removed/);
    // A 404 means the same.
    answer = () => 404;
    file(r, notice("ana", "approval", "approval:a2"));
    await r.run();
    expect(r.devices("ana")).toEqual([]);
    // It is gone after a restart too.
    r.close();
    expect(reach().devices("ana")).toEqual([]);
  });

  it("sends one notice per thing: a repeat replaces, an answer elsewhere drops or withdraws", async () => {
    const r = reach();
    const chrome = browser(r, "ana", "chrome");
    const safari = browser(r, "ana", "safari", "web.push.apple.com");
    // Filed twice before anything was sent: one job per device, with the later words.
    file(r, notice("ana", "approval", "approval:a1"));
    file(r, notice("ana", "approval", "approval:a1", { what: "run pnpm build." }));
    expect(r.pending()).toHaveLength(2);
    await r.run();
    expect(calls).toHaveLength(2);
    const sent = calls.findIndex((c) => c.url.endsWith("/chrome"));
    expect(open(sent, chrome.sub).title).toBe("Bo's agent wants to run pnpm build.");
    const topic = calls[sent]?.headers.topic;

    // Answered before it was sent: nothing goes out for it at all.
    const plan = notice("ana", "plan", "plan:p1");
    file(r, plan);
    settle(r, plan);
    expect(r.pending()).toEqual([]);
    await r.run();
    expect(calls).toHaveLength(2);

    // Answered after it was shown: the notice is withdrawn where a browser allows that.
    settle(r, notice("ana", "approval", "approval:a1"));
    expect(r.pending().map((j) => [j.type, j.deviceId])).toEqual([["withdraw", chrome.device.id]]);
    await r.run();
    expect(calls).toHaveLength(3);
    expect(calls[2]?.url).toContain("/chrome");
    expect(open(2, chrome.sub)).toEqual({ v: 1, type: "withdraw", tag: "approval:a1" });
    // The same topic as the notice, so the push service replaces one it has not delivered yet.
    expect(calls[2]?.headers.topic).toBe(topic);
    // Safari ends a subscription that is sent what it does not show: nothing was sent there.
    expect(calls.filter((c) => c.url.includes("apple.com"))).toHaveLength(1);
    expect(safari.device.id).not.toBe(chrome.device.id);
    // Settled twice is settled once.
    settle(r, notice("ana", "approval", "approval:a1"));
    expect(r.pending()).toEqual([]);
  });

  it("does not send a thing that stopped waiting while it sat in the queue", async () => {
    const r = reach();
    browser(r, "ana");
    answer = () => 503;
    const n = notice("ana", "approval", "approval:a1");
    file(r, n);
    await r.run();
    // The person was taken out of the place it came from: the inbox no longer holds it.
    waiting.delete("ana|approval:a1");
    answer = () => 201;
    clock = NOON + MIN;
    await r.run();
    expect(calls).toHaveLength(1);
    expect(r.pending()).toEqual([]);
  });

  it("respects what each device mutes and its pause, and lets a mention through a pause", async () => {
    const r = reach();
    const quietOne = browser(r, "ana", "quiet");
    const loud = browser(r, "ana", "loud");
    expect(r.setDevicePrefs("ana", quietOne.device.id, { muted: ["approval", "plan"] })).toBe(true);
    expect(r.setDevicePrefs("bo", quietOne.device.id, { muted: [] })).toBe(false);
    file(r, notice("ana", "approval", "approval:a1"));
    file(r, notice("ana", "handoff", "handoff:h1"));
    await r.run();
    expect(calls.map((c) => c.url.split("/").pop()).sort()).toEqual(["loud", "loud", "quiet"]);
    calls = [];
    // Paused for an hour on one device: only a mention reaches it.
    r.setDevicePrefs("ana", loud.device.id, { pausedUntil: NOON + HOUR });
    file(r, notice("ana", "question", "question:q1"));
    file(r, notice("ana", "mention", "mention:m1"));
    await r.run();
    expect(calls.map((c) => c.url.split("/").pop()).sort()).toEqual(["loud", "quiet", "quiet"]);
    expect(
      open(
        calls.findIndex((c) => c.url.endsWith("/loud")),
        loud.sub,
      ).kind,
    ).toBe("mention");
    // The pause lapses by itself.
    calls = [];
    clock = NOON + HOUR + 1;
    file(r, notice("ana", "question", "question:q2"));
    await r.run();
    expect(calls).toHaveLength(2);
  });

  it("holds everything through quiet hours and sends one summary at their end", async () => {
    const r = reach();
    const { sub } = browser(r, "ana");
    r.setPrefs("ana", { quiet: { on: true, start: "22:00", end: "07:00", tz: "Europe/Berlin" } });
    expect(r.view("ana").quiet).toEqual({
      on: true,
      start: "22:00",
      end: "07:00",
      tz: "Europe/Berlin",
    });
    // 23:00 in Berlin.
    clock = Date.UTC(2026, 0, 5, 22, 0);
    const end = Date.UTC(2026, 0, 6, 6, 0);
    const a1 = notice("ana", "approval", "approval:a1");
    file(r, a1);
    file(r, notice("ana", "approval", "approval:a2", { needsYou: 2 }));
    file(r, notice("ana", "mention", "mention:m1"));
    file(r, notice("ana", "plan", "plan:p1"));
    expect(r.pending().every((j) => j.held && j.nextAt === end)).toBe(true);
    await r.run();
    clock = end - MIN;
    await r.run();
    expect(calls).toEqual([]);
    // One of them was answered in the night by someone else.
    settle(r, a1);
    clock = end;
    await r.run();
    expect(calls).toHaveLength(1);
    expect(open(0, sub)).toMatchObject({
      type: "notice",
      tag: SUMMARY_TAG,
      title: "3 things wait on you.",
      body: "1 approval, 1 mention, 1 plan to rate",
      route: "#/inbox",
      needsYou: 2,
    });
    expect(r.pending()).toEqual([]);

    // One thing held is sent as itself at the end, not as a summary of one.
    calls = [];
    clock = Date.UTC(2026, 0, 6, 23, 0);
    file(
      r,
      notice("ana", "handoff", "handoff:h1", { who: "Cy", verb: "offers you", what: "the baton." }),
    );
    clock = Date.UTC(2026, 0, 7, 6, 0);
    await r.run();
    expect(open(0, sub)).toMatchObject({ tag: "handoff:h1", title: "Cy offers you the baton." });

    // Outside the hours a notice goes at once; a time that is not one is refused with a sentence.
    calls = [];
    clock = Date.UTC(2026, 0, 7, 12, 0);
    file(r, notice("ana", "approval", "approval:a9"));
    await r.run();
    expect(calls).toHaveLength(1);
    expect(() => r.setPrefs("ana", { quiet: { on: true, start: "late" } })).toThrow(ReachError);
  });

  it("holds a retry that comes due inside quiet hours", async () => {
    const r = reach();
    browser(r, "ana");
    answer = () => 503;
    clock = Date.UTC(2026, 0, 5, 20, 59, 50);
    r.setPrefs("ana", { quiet: { on: true, start: "22:00", end: "07:00", tz: "Europe/Berlin" } });
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    expect(calls).toHaveLength(1);
    // The retry is due at 22:00:20 in Berlin, inside the hours: it waits for 07:00.
    clock = Date.UTC(2026, 0, 5, 21, 0, 20);
    await r.run();
    expect(calls).toHaveLength(1);
    expect(r.pending()[0]).toMatchObject({ held: true, nextAt: Date.UTC(2026, 0, 6, 6, 0) });
  });

  it("refuses an address that is not a push service's when the device is saved", () => {
    const r = reach({ pushHosts: ["127.0.0.1:9000"] });
    const { keys } = makeSubscriptionKeys();
    const save = (endpoint: string) => () =>
      r.saveDevice("ana", { platform: "web", endpoint, keys });
    for (const endpoint of [
      "https://internal.example.com/hook",
      "http://169.254.169.254/latest/meta-data/",
      "https://fcm.googleapis.com.evil.example/fcm/send/x",
      "http://127.0.0.1:9001/push",
    ]) {
      expect(save(endpoint), endpoint).toThrow(ReachError);
      expect(save(endpoint), endpoint).toThrow(/push services browsers use|https address/);
    }
    expect(r.devices("ana")).toEqual([]);
    // The operator's own host is allowed, with the port it named.
    expect(save("http://127.0.0.1:9000/push/abc")).not.toThrow();
    expect(() =>
      r.saveDevice("ana", {
        platform: "web",
        endpoint: "https://fcm.googleapis.com/fcm/send/x",
        keys: { p256dh: "bm90IGEga2V5", auth: keys.auth },
      }),
    ).toThrow(/not a browser's push keys/);
    expect(() => r.saveDevice("ana", { platform: "web", token: "t" })).toThrow(
      /address and its keys/,
    );
    // A server without a push key says so instead of keeping a device it cannot reach.
    const off = reach({ vapid: null });
    expect(off.view("ana").push).toEqual({ on: false, publicKey: null });
    expect(() =>
      off.saveDevice("bo", { platform: "web", endpoint: "https://fcm.googleapis.com/x", keys }),
    ).toThrow(/no push key/);
  });

  it("does not dial a saved address once it is off the list", async () => {
    const r = reach({ pushHosts: ["push.example.com"] });
    const { keys } = makeSubscriptionKeys();
    r.saveDevice("ana", { platform: "web", endpoint: "https://push.example.com/s/1", keys });
    r.close();
    // The operator took the host off: the device is not called, and comes off the list.
    const strictAgain = reach();
    file(strictAgain, notice("ana", "approval", "approval:a1"));
    await strictAgain.run();
    expect(calls).toEqual([]);
    expect(strictAgain.devices("ana")).toEqual([]);
  });

  it("keeps a device's id when it subscribes again, ten devices at most, and native tokens beside them", () => {
    const r = reach();
    const { keys } = makeSubscriptionKeys();
    const first = r.saveDevice("ana", {
      platform: "web",
      endpoint: "https://fcm.googleapis.com/fcm/send/0",
      keys,
      label: "  Chrome\u0000 on\nmacOS  ",
    });
    expect(first.label).toBe("Chrome onmacOS");
    clock += 1;
    const again = r.saveDevice("ana", {
      platform: "web",
      endpoint: "https://fcm.googleapis.com/fcm/send/0",
      keys: makeSubscriptionKeys().keys,
    });
    expect(again.id).toBe(first.id);
    expect(r.devices("ana")).toHaveLength(1);
    // A phone's token is kept on the list; the server has nothing to send to it with.
    clock += 1;
    r.saveDevice("ana", { platform: "ios", token: "apns-123" });
    expect(r.view("ana").devices.map((d) => [d.platform, d.reachable])).toEqual([
      ["web", true],
      ["ios", false],
    ]);
    for (let i = 1; i <= 12; i++) {
      clock += 1;
      r.saveDevice("ana", {
        platform: "web",
        endpoint: `https://fcm.googleapis.com/fcm/send/${i}`,
        keys,
      });
    }
    expect(r.devices("ana")).toHaveLength(10);
    expect(r.devices("ana").some((d) => d.id === first.id)).toBe(false);
    expect(r.removeDevice("ana", r.devices("ana")[0]?.id ?? "")).toBe(true);
    expect(r.removeDevice("ana", "nope")).toBe(false);
    expect(r.removeDevice("bo", r.devices("ana")[0]?.id ?? "")).toBe(false);
    expect(r.devices("ana")).toHaveLength(9);
  });

  it("moves the native tokens of the old push list to their person and leaves the rest", () => {
    new FileStore(root).writeDoc("push", {
      subs: [
        { userId: "bo", platform: "ios", token: "apns-123" },
        { userId: "bo", platform: "web", token: "t0" },
        { userId: "ana", platform: "android", token: "fcm-9" },
      ],
    });
    const r = reach();
    expect(r.devices("bo").map((d) => [d.platform, d.token])).toEqual([["ios", "apns-123"]]);
    expect(r.devices("ana").map((d) => d.platform)).toEqual(["android"]);
    expect(new FileStore(root).readDoc("push")).toEqual({ subs: [] });
    r.close();
    expect(reach().devices("bo")).toHaveLength(1);
  });

  it("sends a test notice to one device of the person who asked", async () => {
    const r = reach();
    const { device, sub } = browser(r, "ana");
    expect(() => r.test("bo", device.id)).toThrow(/not on your list/);
    r.test("ana", device.id);
    await r.run();
    expect(open(0, sub)).toMatchObject({
      type: "notice",
      title: "Henosis can reach this device.",
      route: "#/settings",
    });
  });

  it("gives a browser to the person who last turned notices on in it", async () => {
    const r = reach();
    const { keys } = makeSubscriptionKeys();
    const endpoint = "https://fcm.googleapis.com/fcm/send/shared";
    r.saveDevice("ana", { platform: "web", endpoint, keys });
    // Bo signs in on the same browser and turns notices on: it is his now, and only his.
    r.saveDevice("bo", { platform: "web", endpoint, keys });
    expect(r.devices("ana")).toEqual([]);
    expect(r.devices("bo")).toHaveLength(1);
    file(r, notice("ana", "approval", "approval:a1"));
    file(r, notice("bo", "approval", "approval:a2"));
    await r.run();
    expect(calls).toHaveLength(1);
    r.close();
    expect(reach().devices("ana")).toEqual([]);
  });

  it("sends nothing from a process that does not hold the database, and writes as a durable store asks", async () => {
    let mine = false;
    let held = 0;
    let released = 0;
    const store = Object.assign(new FileStore(root), {
      holds: async () => mine,
      hold: () => {
        held += 1;
        return () => {
          released += 1;
        };
      },
    }) as LiveStore;
    const r = reach({ store });
    browser(r, "ana");
    file(r, notice("ana", "approval", "approval:a1"));
    // The queue changed: the store is told a write is on its way until the write is made.
    expect(held).toBe(1);
    expect(released).toBe(0);
    r.flush();
    expect(released).toBe(1);
    expect((store.readDoc(QUEUE_DOC) as { jobs: unknown[] }).jobs).toHaveLength(1);
    // Another process serves the database: this one keeps the job and calls nobody.
    await r.run();
    expect(calls).toEqual([]);
    expect(r.pending()).toHaveLength(1);
    mine = true;
    await r.run();
    expect(calls).toHaveLength(1);
    expect(r.pending()).toEqual([]);
  });

  it("keeps the queue and the devices in the database, for a server that starts on an empty disk", async () => {
    const db = newDb();
    const pool = () => {
      const { Pool } = db.adapters.createPg();
      return new Pool() as unknown as PgPool;
    };
    const pg = new PostgresStore(pool());
    await pg.ensureSchema();
    const first = await MirrorStore.open(pg);
    const r = reach({ store: first });
    const { sub } = browser(r, "ana");
    r.setPrefs("ana", { quiet: { on: false, start: "23:00", end: "06:00", tz: "UTC" } });
    answer = () => 503;
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    r.close();
    await first.flush();
    // Nothing of it is on this machine: the documents are rows of the database.
    expect(await pg.readDoc(QUEUE_DOC)).toMatchObject({ jobs: [{ tag: "approval:a1" }] });
    expect(await pg.readDoc(devicesDocOf("ana"))).toMatchObject({ userId: "ana" });

    const second = await MirrorStore.open(new PostgresStore(pool()));
    const again = reach({ store: second });
    expect(again.view("ana").quiet.start).toBe("23:00");
    expect(again.devices("ana")).toHaveLength(1);
    answer = () => 201;
    clock = NOON + MIN;
    await again.run();
    expect(open(calls.length - 1, sub)).toMatchObject({ type: "notice", tag: "approval:a1" });
    again.close();
    await second.flush();
    expect(await pg.readDoc(QUEUE_DOC)).toEqual({ jobs: [] });
  });

  // ---- Mail -----------------------------------------------------------------------------

  it("mails a person with a proven address and no device, with a link to the thing and a stop link", async () => {
    const r = withMail();
    file(r, notice("ana", "approval", "approval:a1"));
    // Bo has no proven address: nothing is queued for him.
    file(r, notice("bo", "approval", "approval:a1"));
    expect(r.pending().map((j) => [j.type, j.userId])).toEqual([["mail", "ana"]]);
    await r.run();
    expect(mails).toHaveLength(1);
    const m = mails[0] as NoticeEmail;
    expect(m.from).toBe("Henosis <notices@example.com>");
    expect(m.to).toEqual(["ana@example.com"]);
    expect(m.subject).toBe("Bo's agent wants to run pnpm test");
    expect(m.text).toContain("Bo's agent wants to run pnpm test.\nInvoice PDF\n");
    expect(m.text).toContain("Open it: https://app.example.com/app/#/p/billing/s/s1");
    const stop = m.text.match(/Stop these emails: (\S+)/)?.[1] ?? "";
    expect(stop).toMatch(/^https:\/\/app\.example\.com\/api\/push\/mail\/stop\?t=/);
    expect(m.html).toContain('href="https://app.example.com/app/#/p/billing/s/s1"');
    expect(m.html).toContain("Stop these emails</a>");
    expect(m.headers).toMatchObject({
      "List-Unsubscribe": `<${stop}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    // No dashes for effect, no exclamation marks: the product's voice.
    expect(m.text).not.toMatch(/[—!]/);
    expect(r.pending()).toEqual([]);
  });

  it("mails one thing once, however often it is filed again", async () => {
    const r = withMail();
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    clock += HOUR;
    file(r, notice("ana", "approval", "approval:a1", { what: "run pnpm build." }));
    expect(r.pending()).toEqual([]);
    await r.run();
    expect(mails).toHaveLength(1);
    // And still once after a restart.
    r.close();
    const again = withMail();
    clock += HOUR;
    file(again, notice("ana", "approval", "approval:a1"));
    await again.run();
    expect(mails).toHaveLength(1);
  });

  it("mails nothing when a device was reached, and mails after ten minutes when none was", async () => {
    const r = withMail();
    browser(r, "ana");
    file(r, notice("ana", "approval", "approval:a1"));
    expect(r.pending().find((j) => j.type === "mail")?.nextAt).toBe(NOON + MAIL_AFTER_MS);
    await r.run();
    // The push service took it: the mail that waited for that is dropped.
    expect(calls).toHaveLength(1);
    expect(r.pending()).toEqual([]);
    clock = NOON + MAIL_AFTER_MS;
    await r.run();
    expect(mails).toEqual([]);

    // The push service is down: ten minutes on, with no device reached, the mail goes.
    answer = () => 503;
    const start = clock;
    file(r, notice("ana", "plan", "plan:p1", { verb: "proposes", what: "a plan of 3 steps." }));
    await r.run();
    clock = start + MAIL_AFTER_MS - 1;
    await r.run();
    expect(mails).toEqual([]);
    clock = start + MAIL_AFTER_MS;
    await r.run();
    expect(mails.map((m) => m.subject)).toEqual(["Bo's agent proposes a plan of 3 steps"]);
    // The thing was answered meanwhile: no mail for it at all.
    const q = notice("ana", "question", "question:q1");
    clock += HOUR;
    file(r, q);
    settle(r, q);
    clock += MAIL_AFTER_MS;
    await r.run();
    expect(mails).toHaveLength(1);
  });

  it("sends at most one mail to a person in fifteen minutes; the rest is one summary after it", async () => {
    const r = withMail();
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    expect(mails).toHaveLength(1);
    clock = NOON + 2 * MIN;
    file(
      r,
      notice("ana", "mention", "mention:m1", {
        who: "Cy",
        verb: "mentioned you in",
        what: "#payments",
        route: "#/c/acme/g1",
      }),
    );
    clock = NOON + 5 * MIN;
    file(r, notice("ana", "plan", "plan:p1", { verb: "proposes", what: "a plan of 3 steps." }));
    const gone = notice("ana", "question", "question:q1");
    file(r, gone);
    await r.run();
    clock = NOON + MAIL_EVERY_MS - 1;
    await r.run();
    expect(mails).toHaveLength(1);
    settle(r, gone);
    clock = NOON + MAIL_EVERY_MS;
    await r.run();
    expect(mails).toHaveLength(2);
    const summary = mails[1] as NoticeEmail;
    expect(summary.subject).toBe("2 things wait on you in Henosis");
    expect(summary.text).toContain("2 things wait on you: 1 mention, 1 plan to rate.");
    expect(summary.text).toContain(
      "Cy mentioned you in #payments\nOpen it: https://app.example.com/app/#/c/acme/g1",
    );
    expect(summary.text).toContain(
      "Everything that waits on you: https://app.example.com/app/#/inbox",
    );
    expect(summary.text).not.toContain("question");
    // And the next one waits its fifteen minutes from that summary.
    file(r, notice("ana", "approval", "approval:a2"));
    await r.run();
    expect(mails).toHaveLength(2);
    clock += MAIL_EVERY_MS;
    await r.run();
    expect(mails).toHaveLength(3);
  });

  it("tries a mail again when the mailer fails, and holds mail through quiet hours", async () => {
    const r = withMail();
    mailFails = true;
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    expect(r.pending()[0]).toMatchObject({ type: "mail", attempts: 1, nextAt: NOON + 30_000 });
    mailFails = false;
    clock = NOON + 30_000;
    await r.run();
    expect(mails).toHaveLength(1);

    r.setPrefs("ana", { quiet: { on: true, start: "22:00", end: "07:00", tz: "UTC" } });
    clock = Date.UTC(2026, 0, 5, 23, 0);
    file(r, notice("ana", "approval", "approval:a2"));
    file(r, notice("ana", "plan", "plan:p1"));
    await r.run();
    expect(mails).toHaveLength(1);
    clock = Date.UTC(2026, 0, 6, 7, 0);
    await r.run();
    expect(mails).toHaveLength(2);
    expect(mails[1]?.subject).toBe("2 things wait on you in Henosis");
  });

  it("mails nobody without a mailer, an address for the links, a secret, or the person's leave", async () => {
    for (const lacking of [
      { mail: null },
      { appUrl: null },
      { appUrl: "not an address" },
      { secret: null },
    ] as Partial<ReachOptions>[]) {
      const r = withMail(lacking);
      expect(r.view("ana").email.available).toBe(false);
      file(r, notice("ana", "approval", "approval:a1"));
      expect(r.pending()).toEqual([]);
    }
    const r = withMail();
    expect(r.view("ana").email).toEqual({ available: true, address: "ana@example.com", on: true });
    expect(r.view("bo").email).toEqual({ available: true, address: null, on: true });
    file(r, notice("ana", "approval", "approval:a1"));
    r.setPrefs("ana", { email: false });
    // Turning mail off takes what was queued with it.
    expect(r.pending()).toEqual([]);
    file(r, notice("ana", "approval", "approval:a2"));
    await r.run();
    expect(mails).toEqual([]);
    expect(() => r.setPrefs("ana", { email: "no" })).toThrow(/on or off/);
  });

  it("learns the proven address from a verified sign-in where the server keeps no accounts", async () => {
    const r = withMail({ emailOf: undefined });
    const who = { userId: "dee", name: "Dee", groups: [] };
    // A dev-mode assertion proves nothing, and neither does a token without a proven address.
    r.seen({ ...who, email: "dee@example.com", verified: false });
    r.seen({ ...who, email: null, verified: true });
    file(r, notice("dee", "approval", "approval:a1"));
    expect(r.pending()).toEqual([]);
    r.seen({ ...who, email: "dee@example.com", verified: true });
    expect(r.view("dee").email.address).toBe("dee@example.com");
    file(r, notice("dee", "approval", "approval:a2"));
    await r.run();
    expect(mails.map((m) => m.to)).toEqual([["dee@example.com"]]);
    // A later sign-in whose address is no longer proven takes it away again.
    r.seen({ ...who, email: null, verified: true });
    expect(r.view("dee").email.address).toBeNull();
    r.close();
    expect(withMail({ emailOf: undefined }).view("dee").email.address).toBeNull();
  });

  it("stops a person's mail from the link alone, and turns it on again from the same page", async () => {
    const r = withMail();
    file(r, notice("ana", "approval", "approval:a1"));
    await r.run();
    const stop = mails[0]?.text.match(/Stop these emails: (\S+)/)?.[1] ?? "";
    const token = new URL(stop).searchParams.get("t") ?? "";
    expect(r.stopUrl("ana")).toBe(stop);
    // A token nobody signed changes nothing.
    expect(r.stopMail(`${token}x`, false)).toBeNull();
    expect(r.stopMail("", false)).toBeNull();
    expect(r.view("ana").email.on).toBe(true);
    expect(r.stopMail(token, false)).toBe("stopped");
    expect(r.view("ana").email.on).toBe(false);
    clock += HOUR;
    file(r, notice("ana", "approval", "approval:a2"));
    await r.run();
    expect(mails).toHaveLength(1);
    // It is off after a restart, and the same link turns it on again.
    r.close();
    const again = withMail();
    expect(again.view("ana").email.on).toBe(false);
    expect(again.stopMail(token, true)).toBe("resumed");
    expect(again.view("ana").email.on).toBe(true);
  });
});

describe("the stop link's token and the mail's words", () => {
  const SECRET = "a-test-secret-of-enough-length";

  it("names one person and is refused when anything in it was changed", () => {
    const token = stopToken(SECRET, "ana@example.com");
    expect(readStopToken(SECRET, token)).toBe("ana@example.com");
    expect(stopToken(SECRET, "ana@example.com")).toBe(token);
    // Another person's id under this signature, another secret, a cut token, no token.
    const [, sig] = token.split(".");
    const forged = `${Buffer.from("bo@example.com").toString("base64url")}.${sig}`;
    expect(readStopToken(SECRET, forged)).toBeNull();
    expect(readStopToken("another-secret-of-enough-length", token)).toBeNull();
    expect(readStopToken(SECRET, token.slice(0, -2))).toBeNull();
    expect(readStopToken(SECRET, "")).toBeNull();
    expect(readStopToken(SECRET, ".")).toBeNull();
    expect(readStopToken(SECRET, "x".repeat(5000))).toBeNull();
    // The token carries no secret: the id, and a signature that is not the secret.
    expect(token).not.toContain(SECRET);
  });

  it("writes a plain text part that reads whole and an HTML part that escapes what it is given", () => {
    const one = renderNoticeMail({
      items: [
        {
          kind: "approval",
          tag: "approval:a1",
          title: 'Bo\'s agent wants to run echo "<b>hi</b>" & exit.',
          body: "Q3 <plan>",
          route: "#/p/x/s/y",
          link: "henosis://p/x/s/y",
          at: 0,
        },
      ],
      appUrl: "https://app.example.com",
      stopUrl: "https://app.example.com/api/push/mail/stop?t=abc",
    });
    expect(one.text).toBe(
      [
        'Bo\'s agent wants to run echo "<b>hi</b>" & exit.',
        "Q3 <plan>",
        "Open it: https://app.example.com/#/p/x/s/y",
        "",
        "You get this because something in Henosis waits on you and no device of yours was reached.",
        "Stop these emails: https://app.example.com/api/push/mail/stop?t=abc",
        "",
      ].join("\n"),
    );
    expect(one.html).toContain("echo &quot;&lt;b&gt;hi&lt;/b&gt;&quot; &amp; exit.");
    expect(one.html).not.toContain("<b>hi</b>");
    expect(one.html).toContain("Q3 &lt;plan&gt;");
    expect(one.html).not.toMatch(/font-style:\s*italic|text-transform/);
  });

  it("answers the stop link with a page that says what happened", () => {
    expect(stopPage("stopped", "tok")).toContain("Emails are off");
    expect(stopPage("stopped", "tok")).toContain('action="/api/push/mail/stop?t=tok&amp;resume=1"');
    expect(stopPage("resumed", "tok")).toContain("Emails are on");
    const refused = stopPage("refused", "");
    expect(refused).toContain("Nothing was changed");
    expect(refused).not.toContain("<form");
  });
});
