/**
 * Built-in accounts (packages/server/src/accounts.ts, accountsApi.ts): how a password and a
 * session are kept, the limits (by an injected clock), codes by mail, the operator's reset
 * link, two instances over one store, and that a server of workspaces stays one: an account in
 * no workspace reads nothing of any.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join, join as pathJoin } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { newDb } from "pg-mem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  AccountError,
  type AccountLimits,
  Accounts,
  addressBucket,
  cleanEmail,
  hashPassword,
  MISMATCH,
  needsRehash,
  SCRYPT,
  verifyPassword,
} from "../src/accounts.js";
import { clientAddress, trustProxyFromEnv } from "../src/accountsApi.js";
import { authConfigFromEnv } from "../src/auth.js";
import { HenosisServer } from "../src/server.js";
import { FileStore, MirrorStore, type PgPool, PostgresStore } from "../src/store/index.js";

const PASSWORD = "correct horse battery";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

interface Mail {
  to: string[];
  subject: string;
  text: string;
  from: string;
}

function make(opts: { limits?: Partial<AccountLimits>; mail?: boolean; root?: string } = {}) {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "henosis-accounts-"));
  if (!opts.root) roots.push(root);
  const clock = { now: 1_700_000_000_000 };
  const sent: Mail[] = [];
  const accounts = new Accounts({
    store: new FileStore(root),
    now: () => clock.now,
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(opts.mail
      ? {
          mailFrom: "Henosis <no-reply@henosis.test>",
          mailer: {
            send: async (m: Mail) => {
              sent.push(m);
            },
          },
        }
      : {}),
  });
  const doc = (name: string) => readFileSync(join(root, `${name}.json`), "utf8");
  const codeOf = (m: Mail | undefined) => m?.text.match(/\b(\d{6})\b/)?.[1] ?? "";
  return { root, clock, accounts, sent, doc, codeOf };
}

/** The refusal a promise ends in, as the route would answer it. */
async function refusal(work: Promise<unknown> | (() => unknown)): Promise<AccountError> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (err) {
    if (err instanceof AccountError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

const ana = { name: "Ana Moreau", email: "ana@example.com", password: PASSWORD };

describe("a password is kept as a salted scrypt hash", () => {
  it("carries its parameters, verifies in constant time, and never repeats a salt", async () => {
    const a = await hashPassword(PASSWORD);
    const b = await hashPassword(PASSWORD);
    expect(a).toMatch(/^scrypt\$32768\$8\$1\$[\w-]{22}\$[\w-]{43}$/);
    expect(SCRYPT.N).toBeGreaterThanOrEqual(2 ** 15);
    expect(a).not.toBe(b);
    expect(a).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}.`, a)).toBe(false);
    expect(await verifyPassword(PASSWORD, "scrypt$3$8$1$AAAA$AAAA")).toBe(false);
    expect(await verifyPassword(PASSWORD, "plain")).toBe(false);
    expect(needsRehash(a)).toBe(false);
  });

  it("rewrites a hash made at a lower cost the next time its owner signs in", async () => {
    const t = make();
    await t.accounts.signUp(ana, "10.0.0.1");
    const weak = await hashPassword(PASSWORD, { N: 1 << 12, r: 8, p: 1 });
    expect(needsRehash(weak)).toBe(true);
    const doc = JSON.parse(t.doc("accounts")) as { accounts: { hash: string }[] };
    (doc.accounts[0] as { hash: string }).hash = weak;
    new FileStore(t.root).writeDoc("accounts", doc);
    t.accounts.reload();
    await t.accounts.signIn(ana, "10.0.0.1");
    expect(t.doc("accounts")).toContain("scrypt$32768$8$1$");
    expect(t.doc("accounts")).not.toContain("scrypt$4096$");
  });
});

describe("signing up", () => {
  it("keeps one account per email, trimmed and lower-cased, under an opaque id", async () => {
    const t = make();
    const made = await t.accounts.signUp({ ...ana, email: "  Ana@Example.COM " }, "10.0.0.1");
    expect(made.account).toMatchObject({ name: "Ana Moreau", email: "ana@example.com" });
    expect(made.account.id).toMatch(/^u_[0-9a-f]{20}$/);
    expect(made.account.id).not.toContain("ana");
    expect(made.account.emailProven).toBe(false);
    const again = await refusal(
      t.accounts.signUp({ ...ana, email: "ANA@example.com" }, "10.0.0.2"),
    );
    expect(again).toMatchObject({ status: 409, field: "email" });
    expect(again.message).toBe("That email already has an account. Sign in instead.");
    // Nothing of the password, the token or a hash of another shape reaches the documents.
    const kept = t.doc("accounts") + t.doc("account-sessions");
    expect(kept).not.toContain(PASSWORD);
    expect(kept).not.toContain(made.token);
    expect(JSON.stringify(made)).not.toContain("scrypt$");
  });

  it("says which field is wrong: the name, the email, the password", async () => {
    const t = make();
    const no = (over: Record<string, unknown>) =>
      refusal(t.accounts.signUp({ ...ana, ...over }, "a"));
    expect(await no({ name: "  " })).toMatchObject({ status: 400, field: "name" });
    for (const email of ["ana", "ana@", "@example.com", "ana@example", "a b@example.com", 7])
      expect(await no({ email })).toMatchObject({ status: 400, field: "email" });
    expect(await no({ password: "too short" })).toMatchObject({ status: 400, field: "password" });
    expect(await no({ password: "x".repeat(201) })).toMatchObject({ field: "password" });
    // The email itself is not a password, however it is cased.
    const own = await no({ email: "ana.moreau@example.com", password: "Ana.Moreau@example.com" });
    expect(own).toMatchObject({
      field: "password",
      message: "Your email cannot be your password.",
    });
    expect(t.accounts.count).toBe(0);
    expect(cleanEmail("Bo@Example.org ")).toBe("bo@example.org");
  });

  it("stops at so many from one address in an hour, and at the ceiling of accounts", async () => {
    const t = make({ limits: { signUpPerAddress: 2, maxAccounts: 3 } });
    const up = (n: number, address: string) =>
      t.accounts.signUp({ ...ana, email: `p${n}@example.com` }, address);
    await up(1, "10.0.0.1");
    await up(2, "10.0.0.1");
    const third = await refusal(up(3, "10.0.0.1"));
    expect(third.status).toBe(429);
    expect(third.retryAfter).toBe(3600);
    // An hour on, the same address may again; another address was never held back.
    await up(3, "10.0.0.2");
    t.clock.now += HOUR;
    expect(await refusal(up(4, "10.0.0.1"))).toMatchObject({ status: 503 });
    expect(t.accounts.count).toBe(3);
  });
});

describe("a session", () => {
  it("is a random token shown once, kept only as its hash, and ends thirty days after its last use", async () => {
    const t = make();
    const { token, account } = await t.accounts.signUp(ana, "10.0.0.1");
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(t.doc("account-sessions")).not.toContain(token);
    expect(t.doc("account-sessions")).toMatch(/"hash":"[0-9a-f]{64}"/);
    expect(t.accounts.principalOfToken(token)).toEqual({
      userId: account.id,
      name: "Ana Moreau",
      // No mailer: nobody showed they hold the address, so the session names none.
      email: null,
      groups: [],
      verified: true,
    });
    // Used on day 29, it lives to day 59; left alone past its end, it is gone.
    t.clock.now += 29 * DAY;
    expect(t.accounts.principalOfToken(token)?.userId).toBe(account.id);
    t.clock.now += 29 * DAY;
    expect(t.accounts.principalOfToken(token)?.userId).toBe(account.id);
    t.clock.now += 30 * DAY + 1;
    expect(t.accounts.principalOfToken(token)).toBeNull();
    for (const bad of ["", "nope", "x".repeat(500)])
      expect(t.accounts.principalOfToken(bad)).toBeNull();
  });

  it("is new at every sign-in, and a sign-out ends that one alone", async () => {
    const t = make();
    const first = await t.accounts.signUp(ana, "10.0.0.1");
    const second = await t.accounts.signIn(ana, "10.0.0.1");
    expect(second.token).not.toBe(first.token);
    t.accounts.signOut(first.token);
    expect(t.accounts.principalOfToken(first.token)).toBeNull();
    expect(t.accounts.principalOfToken(second.token)).not.toBeNull();
    // A token nobody was given signs nobody out and signs nobody in.
    t.accounts.signOut("made-up");
    expect(t.accounts.view(first.account.id)?.sessions).toBe(1);
  });

  it("ends everywhere else when the password changes, which asks for the current one", async () => {
    const t = make();
    const here = await t.accounts.signUp(ana, "10.0.0.1");
    const there = await t.accounts.signIn(ana, "10.0.0.2");
    const next = "a new and longer password";
    const wrong = await refusal(
      t.accounts.changePassword(here.token, { current: "not it at all", next }, "10.0.0.1"),
    );
    expect(wrong).toMatchObject({ status: 401, field: "current" });
    const short = await refusal(
      t.accounts.changePassword(here.token, { current: PASSWORD, next: "short" }, "10.0.0.1"),
    );
    expect(short).toMatchObject({ status: 400, field: "password" });
    expect(t.accounts.principalOfToken(there.token)).not.toBeNull();
    const done = await t.accounts.changePassword(
      here.token,
      { current: PASSWORD, next },
      "10.0.0.1",
    );
    expect(done.ended).toBe(1);
    expect(t.accounts.principalOfToken(here.token)).not.toBeNull();
    expect(t.accounts.principalOfToken(there.token)).toBeNull();
    expect((await refusal(t.accounts.signIn(ana, "10.0.0.3"))).message).toBe(MISMATCH);
    await t.accounts.signIn({ ...ana, password: next }, "10.0.0.3");
    // Sign out everywhere ends them all, the one that asked included.
    expect(t.accounts.signOutEverywhere(here.account.id)).toBe(2);
    expect(t.accounts.principalOfToken(here.token)).toBeNull();
  });

  it("is one of at most so many: a sign-in past the ceiling ends the one used longest ago", async () => {
    const t = make({ limits: { maxSessionsPerAccount: 3, signInPerEmail: 50 } });
    const tokens = [(await t.accounts.signUp(ana, "10.0.0.1")).token];
    for (let i = 0; i < 3; i++) {
      t.clock.now += MINUTE;
      tokens.push((await t.accounts.signIn(ana, "10.0.0.1")).token);
    }
    expect(tokens.map((tk) => t.accounts.principalOfToken(tk) !== null)).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });
});

describe("signing in is limited", () => {
  it("says one sentence for a wrong password and an unknown email, and waits longer after each failure", async () => {
    const t = make({ limits: { freeFailures: 2, firstWaitMs: 5000 } });
    await t.accounts.signUp(ana, "10.0.0.1");
    const tryIt = (email: string, password: string, address = "10.0.0.9") =>
      refusal(t.accounts.signIn({ email, password }, address));
    const wrong = await tryIt(ana.email, "not the password");
    const unknown = await tryIt("nobody@example.com", "not the password");
    expect(wrong.message).toBe("That email and password do not match.");
    expect({ status: unknown.status, message: unknown.message, field: unknown.field }).toEqual({
      status: wrong.status,
      message: wrong.message,
      field: wrong.field,
    });
    // The second failure is free; the third starts a wait, and during it even the right
    // password is not looked at. An email nobody has waits the same way.
    await tryIt(ana.email, "not the password");
    await tryIt(ana.email, "not the password");
    const held = await tryIt(ana.email, PASSWORD);
    expect(held).toMatchObject({ status: 429, retryAfter: 5 });
    await tryIt("nobody@example.com", "x");
    await tryIt("nobody@example.com", "x");
    expect(await tryIt("nobody@example.com", "x")).toMatchObject({ status: 429, retryAfter: 5 });
    // The wait doubles: 5 s, then 10 s, then 20 s.
    t.clock.now += 5000;
    await tryIt(ana.email, "not the password");
    expect(await tryIt(ana.email, PASSWORD)).toMatchObject({ status: 429, retryAfter: 10 });
    t.clock.now += 10_000;
    await tryIt(ana.email, "not the password");
    expect(await tryIt(ana.email, PASSWORD)).toMatchObject({ status: 429, retryAfter: 20 });
    // Someone else failing on her email from another address does not hold her up at hers.
    const own = await t.accounts.signIn(ana, "10.0.0.1");
    expect(own.token).toBeTruthy();
    // Once the wait is over the right password works, and the count starts again.
    t.clock.now += 20_000;
    await t.accounts.signIn(ana, "10.0.0.9");
    expect((await tryIt(ana.email, "not the password")).status).toBe(401);
  });

  it("counts attempts by client address and by email inside a window", async () => {
    const t = make({
      limits: {
        signInPerAddress: 4,
        signInPerEmail: 6,
        freeFailures: 100,
        signInWindowMs: 15 * MINUTE,
      },
    });
    await t.accounts.signUp(ana, "10.0.0.1");
    const tryIt = (email: string, address: string) =>
      refusal(t.accounts.signIn({ email, password: "not the password" }, address));
    // One address, many emails: the fifth attempt is refused whatever it names.
    for (let i = 0; i < 4; i++)
      expect((await tryIt(`p${i}@example.com`, "10.1.1.1")).status).toBe(401);
    expect(await tryIt("p9@example.com", "10.1.1.1")).toMatchObject({
      status: 429,
      retryAfter: 900,
    });
    // One email, many addresses: six in the window, then nobody may try it, its owner included.
    for (let i = 0; i < 6; i++) expect((await tryIt(ana.email, `10.2.0.${i}`)).status).toBe(401);
    expect((await tryIt(ana.email, "10.2.0.99")).status).toBe(429);
    expect((await refusal(t.accounts.signIn(ana, "10.0.0.1"))).status).toBe(429);
    // Sessions that exist are untouched, and the window ends.
    t.clock.now += 15 * MINUTE;
    await t.accounts.signIn(ana, "10.0.0.1");
    expect((await tryIt("p1@example.com", "10.1.1.1")).status).toBe(401);
  });

  it("counts an IPv6 subscriber once, and reads x-forwarded-for only as far as it was told to trust", () => {
    expect(addressBucket("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(
      addressBucket("2001:db8:1:2::1"),
    );
    expect(addressBucket("2001:db8:1:3::1")).not.toBe(addressBucket("2001:db8:1:2::1"));
    expect(addressBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(addressBucket(undefined)).toBe("unknown");
    const req = (xff: string | undefined, remote = "198.51.100.1") =>
      ({
        socket: { remoteAddress: remote },
        headers: xff === undefined ? {} : { "x-forwarded-for": xff },
      }) as unknown as IncomingMessage;
    // Trusting no proxy: the header is whatever the client wrote, and is not read.
    expect(clientAddress(req("1.1.1.1"), 0)).toBe("198.51.100.1");
    // One proxy: the last entry is what that proxy saw; what the client put before it is not read.
    expect(clientAddress(req("1.1.1.1, 203.0.113.7"), 1)).toBe("203.0.113.7");
    expect(clientAddress(req("9.9.9.9, 1.1.1.1, 203.0.113.7"), 1)).toBe("203.0.113.7");
    expect(clientAddress(req("9.9.9.9, 203.0.113.7, 10.0.0.2"), 2)).toBe("203.0.113.7");
    expect(clientAddress(req(undefined), 1)).toBe("198.51.100.1");
    expect(trustProxyFromEnv({})).toBe(0);
    expect(trustProxyFromEnv({}, 1)).toBe(1);
    expect(trustProxyFromEnv({ HENOSIS_TRUST_PROXY: "2" })).toBe(2);
    expect(() => trustProxyFromEnv({ HENOSIS_TRUST_PROXY: "yes" })).toThrow("HENOSIS_TRUST_PROXY");
  });
});

describe("with a mailer", () => {
  it("proves an email by a six-digit code that is hashed at rest, lasts fifteen minutes and takes five tries", async () => {
    const t = make({ mail: true });
    const { token, account } = await t.accounts.signUp(ana, "10.0.0.1");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ to: ["ana@example.com"], subject: "Your Henosis code" });
    const code = t.codeOf(t.sent[0]);
    expect(code).toMatch(/^\d{6}$/);
    expect(t.doc("accounts")).not.toContain(code);
    expect(t.accounts.view(account.id)).toMatchObject({ emailProven: false, codePending: true });
    // Signed in and working meanwhile, with no address to their name yet.
    expect(t.accounts.principalOfToken(token)?.email).toBeNull();
    const wrong = code === "000000" ? "000001" : "000000";
    expect(await refusal(() => t.accounts.confirmEmail(account.id, wrong))).toMatchObject({
      status: 400,
      field: "code",
    });
    t.accounts.confirmEmail(account.id, ` ${code.slice(0, 3)} ${code.slice(3)} `);
    expect(t.accounts.view(account.id)).toMatchObject({ emailProven: true, codePending: false });
    expect(t.accounts.principalOfToken(token)?.email).toBe("ana@example.com");

    // A second person: five wrong tries end the code, and the right one no longer fits.
    const bo = await t.accounts.signUp({ ...ana, name: "Bo", email: "bo@example.com" }, "10.0.0.1");
    const boCode = t.codeOf(t.sent[1]);
    const boWrong = boCode === "111111" ? "111112" : "111111";
    for (let i = 0; i < 5; i++)
      await refusal(() => t.accounts.confirmEmail(bo.account.id, boWrong));
    await refusal(() => t.accounts.confirmEmail(bo.account.id, boCode));
    expect(t.accounts.view(bo.account.id)?.emailProven).toBe(false);
    // A new code: not within the minute, then yes; and it is dead after fifteen minutes.
    expect((await refusal(() => t.accounts.resendCode(bo.account.id))).status).toBe(429);
    t.clock.now += MINUTE;
    t.accounts.resendCode(bo.account.id);
    const fresh = t.codeOf(t.sent[2]);
    t.clock.now += 15 * MINUTE;
    await refusal(() => t.accounts.confirmEmail(bo.account.id, fresh));
    t.accounts.resendCode(bo.account.id);
    t.accounts.confirmEmail(bo.account.id, t.codeOf(t.sent[3]));
    expect(t.accounts.principalOfToken(bo.token)?.email).toBe("bo@example.com");
  });

  it("resets a password by a mailed code, answers the same for an email nobody has, and ends every session", async () => {
    const t = make({ mail: true, limits: { resetPerEmail: 2 } });
    const { token, account } = await t.accounts.signUp(ana, "10.0.0.1");
    t.sent.length = 0;
    expect(t.accounts.requestReset("nobody@example.com", "10.0.0.5")).toBeUndefined();
    expect(t.sent).toHaveLength(0);
    expect(t.accounts.requestReset(" Ana@example.com", "10.0.0.5")).toBeUndefined();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]?.subject).toBe("Your Henosis password reset code");
    const code = t.codeOf(t.sent[0]);
    const next = "another long password";
    const guess = code === "222222" ? "222223" : "222222";
    const bad = await refusal(
      t.accounts.resetWithCode({ email: ana.email, code: guess, password: next }, "10.0.0.5"),
    );
    const nobody = await refusal(
      t.accounts.resetWithCode({ email: "nobody@example.com", code, password: next }, "10.0.0.5"),
    );
    expect(nobody.message).toBe(bad.message);
    expect(nobody.status).toBe(bad.status);
    await t.accounts.resetWithCode({ email: ana.email, code, password: next }, "10.0.0.5");
    expect(t.accounts.principalOfToken(token)).toBeNull();
    // The code is spent, the old password is gone, and holding the code proved the address.
    await refusal(
      t.accounts.resetWithCode({ email: ana.email, code, password: PASSWORD }, "10.0.0.5"),
    );
    expect((await refusal(t.accounts.signIn(ana, "10.0.0.6"))).message).toBe(MISMATCH);
    await t.accounts.signIn({ ...ana, password: next }, "10.0.0.6");
    expect(t.accounts.view(account.id)?.emailProven).toBe(true);
    // Past the limit for one email nothing more is mailed, and the answer does not change.
    t.accounts.requestReset(ana.email, "10.0.0.5");
    expect(t.accounts.requestReset(ana.email, "10.0.0.5")).toBeUndefined();
    expect(t.sent).toHaveLength(2);
  });

  it("without one, sends nothing, proves nothing, and says who to ask for a reset", async () => {
    const t = make();
    const { account } = await t.accounts.signUp(ana, "10.0.0.1");
    expect(t.accounts.mail).toBe(false);
    expect(t.accounts.view(account.id)).toMatchObject({ emailProven: false, codePending: false });
    const reset = await refusal(() => t.accounts.requestReset(ana.email, "10.0.0.1"));
    expect(reset.message).toBe("Ask whoever runs this server to reset it.");
    expect((await refusal(() => t.accounts.resendCode(account.id))).status).toBe(404);
  });
});

describe("the operator's reset link", () => {
  it("is made beside a running server, works once for an hour, and ends every session", async () => {
    const t = make();
    const { token } = await t.accounts.signUp(ana, "10.0.0.1");
    // What `henosis account reset` does: another process, the same folder.
    const cli = new Accounts({ store: new FileStore(t.root), now: () => t.clock.now });
    expect(cli.createResetToken("nobody@example.com")).toBeNull();
    const link = cli.createResetToken(" Ana@Example.com") as string;
    expect(link).toMatch(/^[\w-]{43}$/);
    expect(t.doc("account-resets")).not.toContain(link);
    const next = "the password after the link";
    const short = await refusal(t.accounts.resetWithToken({ token: link, password: "short" }, "a"));
    expect(short.field).toBe("password");
    expect(
      (await refusal(t.accounts.resetWithToken({ token: "made-up", password: next }, "a"))).status,
    ).toBe(400);
    await t.accounts.resetWithToken({ token: link, password: next }, "10.0.0.7");
    expect(t.accounts.principalOfToken(token)).toBeNull();
    await t.accounts.signIn({ ...ana, password: next }, "10.0.0.7");
    expect(
      (await refusal(t.accounts.resetWithToken({ token: link, password: PASSWORD }, "b"))).status,
    ).toBe(400);
    // A link nobody opened is dead after an hour.
    const late = cli.createResetToken(ana.email) as string;
    t.clock.now += HOUR + 1;
    expect(
      (await refusal(t.accounts.resetWithToken({ token: late, password: PASSWORD }, "c"))).status,
    ).toBe(400);
  });
});

async function database(): Promise<() => PostgresStore> {
  const db = newDb();
  const open = () => {
    const { Pool } = db.adapters.createPg();
    return new PostgresStore(new Pool() as unknown as PgPool);
  };
  await open().ensureSchema();
  return open;
}

describe("two instances over one store", () => {
  it("know each other's accounts and sessions once they read the documents again", async () => {
    const open = await database();
    const storeA = await MirrorStore.open(open());
    const storeB = await MirrorStore.open(open());
    const a = new Accounts({ store: storeA });
    const b = new Accounts({ store: storeB });
    const sync = async (from: MirrorStore, to: MirrorStore, into: Accounts) => {
      await from.flush();
      const changed = await to.refreshDocs();
      into.reload();
      return changed;
    };
    const made = await a.signUp(ana, "10.0.0.1");
    expect(b.principalOfToken(made.token)).toBeNull();
    expect(await sync(storeA, storeB, b)).toEqual(
      expect.arrayContaining(["accounts", "account-sessions"]),
    );
    expect(b.principalOfToken(made.token)?.userId).toBe(made.account.id);
    // The other instance refuses the same email, signs her in, and its sign-out reaches the first.
    expect((await refusal(b.signUp(ana, "10.0.0.2"))).status).toBe(409);
    const second = await b.signIn(ana, "10.0.0.2");
    b.signOut(made.token);
    await sync(storeB, storeA, a);
    expect(a.principalOfToken(made.token)).toBeNull();
    expect(a.principalOfToken(second.token)?.userId).toBe(made.account.id);
    await storeA.close();
    await storeB.close();
  });

  it("a token one server just made is good at the other at once", async () => {
    const open = await database();
    const roots2 = [0, 1].map(() => mkdtempSync(join(tmpdir(), "henosis-accounts-pair-")));
    roots.push(...roots2);
    const servers = await Promise.all(
      roots2.map(
        async (root) =>
          new HenosisServer({
            root,
            store: await MirrorStore.open(open()),
            model: new ScriptedModel(),
            tools: defaultTools(),
            tenancy: "workspaces",
            auth: { mode: "accounts" },
          }),
      ),
    );
    const [one, two] = await Promise.all(
      servers.map(async (s) => `http://127.0.0.1:${await s.listen(0)}`),
    );
    try {
      const up = await fetch(`${one}/api/account/signup`, {
        method: "POST",
        body: JSON.stringify(ana),
      });
      expect(up.status).toBe(201);
      const { token, account } = (await up.json()) as { token: string; account: { id: string } };
      await servers[0]?.store.flush();
      const me = await fetch(`${two}/api/me`, { headers: { authorization: `Bearer ${token}` } });
      expect(me.status).toBe(200);
      const mine = await fetch(`${two}/api/account`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(((await mine.json()) as { account: { id: string } }).account.id).toBe(account.id);
    } finally {
      await Promise.all(servers.map((s) => s.close()));
    }
  });
});

describe("a server of workspaces with built-in accounts", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-accounts-server-"));
    roots.push(root);
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      auth: { mode: "accounts", signup: "open" },
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  });
  afterAll(async () => {
    await server.close();
  });

  const call = async (
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
    headers: Record<string, string> = {},
    at = base,
  ) => {
    const res = await fetch(`${at}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status, text, body: parsed as never, headers: res.headers };
  };
  const signUp = async (name: string, email: string, at = base) => {
    const res = await call(
      "POST",
      "/api/account/signup",
      null,
      { name, email, password: PASSWORD },
      {},
      at,
    );
    expect(res.status).toBe(201);
    return res.body as { token: string; account: { id: string; name: string } };
  };

  it("reads the mode from the environment and tells the sign-in page what it needs", async () => {
    expect(authConfigFromEnv({ HENOSIS_AUTH: "accounts" })).toMatchObject({
      mode: "accounts",
      signup: "open",
    });
    expect(authConfigFromEnv({ HENOSIS_AUTH: "accounts", HENOSIS_SIGNUP: "closed" })).toMatchObject(
      {
        signup: "closed",
      },
    );
    expect(() => authConfigFromEnv({ HENOSIS_AUTH: "accounts", HENOSIS_SIGNUP: "maybe" })).toThrow(
      "HENOSIS_SIGNUP",
    );
    expect(() => authConfigFromEnv({ HENOSIS_AUTH: "passwords" })).toThrow("accounts");
    expect(authConfigFromEnv({})).toEqual({ mode: "dev", token: undefined });
    const auth = await call("GET", "/api/auth", null);
    expect(auth.body).toEqual({ mode: "accounts", signup: "open", mail: false });
    expect(server.describe()).toMatchObject({ auth: "accounts", tenancy: "workspaces" });
  });

  it("signs a person up and in over HTTP, and the token is their bearer on HTTP and on the socket", async () => {
    const ana1 = await signUp("Ana", "ana@acme.test");
    const made = await call("POST", "/api/account/signup", null, {
      name: "Ana",
      email: "ana@acme.test",
      password: PASSWORD,
    });
    expect(made.status).toBe(409);
    expect(made.body).toEqual({
      error: "That email already has an account. Sign in instead.",
      field: "email",
    });
    const wrong = await call("POST", "/api/account/signin", null, {
      email: "ana@acme.test",
      password: "not the password",
    });
    const unknown = await call("POST", "/api/account/signin", null, {
      email: "who@acme.test",
      password: "not the password",
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: "That email and password do not match." });
    expect(unknown.status).toBe(wrong.status);
    expect(unknown.text).toBe(wrong.text);
    const inn = await call("POST", "/api/account/signin", null, {
      email: "ANA@acme.test",
      password: PASSWORD,
    });
    expect(inn.status).toBe(200);
    expect(inn.headers.get("cache-control")).toBe("no-store");
    const token = (inn.body as { token: string }).token;
    expect(token).not.toBe(ana1.token);
    // Nobody without a session reads anything; a made-up token is nobody; a user id beside a
    // real token must be the token's own.
    expect((await call("GET", "/api/me", null)).status).toBe(401);
    expect((await call("GET", "/api/me", "made-up-token")).status).toBe(401);
    expect((await call("GET", "/api/account", null)).status).toBe(401);
    expect((await call("GET", `/api/me?user=someone-else`, token)).status).toBe(401);
    const me = await call("GET", "/api/me", token);
    expect(me.body).toMatchObject({ tenancy: "workspaces", projects: [] });
    const account = await call("GET", "/api/account", token);
    expect(account.body).toEqual({
      account: {
        id: ana1.account.id,
        name: "Ana",
        email: "ana@acme.test",
        emailProven: false,
        codePending: false,
        sessions: 2,
      },
      mail: false,
    });
    expect(account.text).not.toContain("scrypt");
    // The session token is not taken from the address on an account route.
    expect((await call("GET", `/api/account?token=${token}`, null)).status).toBe(401);

    // She makes her workspace and joins a session over the socket with the same token.
    const ws1 = await call("POST", "/api/workspaces", token, { name: "Acme" });
    expect(ws1.status).toBe(201);
    const first = (ws1.body as { workspace: { teams: { projects: { id: string }[] }[] } }).workspace
      .teams[0]?.projects[0]?.id as string;
    const join = (tk: string | undefined) =>
      new Promise<{ type: string; message?: string }>((resolve, reject) => {
        const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
        ws.on("error", reject);
        ws.on("open", () =>
          ws.send(
            JSON.stringify({
              type: "join",
              sessionId: "s-accounts",
              projectId: first,
              actor: { id: ana1.account.id, kind: "human", name: "Someone Else" },
              ...(tk ? { token: tk } : {}),
            }),
          ),
        );
        ws.once("message", (raw) => {
          resolve(JSON.parse(raw.toString()) as { type: string; message?: string });
          ws.close();
        });
      });
    expect((await join(token)).type).toBe("joined");
    // The actor is who the token says, by the server's hand: the name a client typed is not used.
    await server.store.flush();
    const log = readFileSync(pathJoin(root, "sessions", "s-accounts", "log.json"), "utf8");
    expect(log).toContain(`"ownerId":"${ana1.account.id}"`);
    expect(log).not.toContain("Someone Else");
    expect(await join(undefined)).toMatchObject({ type: "error" });
    expect((await join("made-up-token")).message).toContain("unauthorized");

    // Signing out ends that session alone; signing out everywhere ends the rest.
    expect((await call("POST", "/api/account/signout", token)).status).toBe(200);
    expect((await call("GET", "/api/me", token)).status).toBe(401);
    expect((await call("GET", "/api/me", ana1.token)).status).toBe(200);
    expect((await call("POST", "/api/account/signout-all", ana1.token)).body).toMatchObject({
      ended: 1,
    });
    expect((await call("GET", "/api/me", ana1.token)).status).toBe(401);
  });

  it("an account in no workspace reads nothing of any, and account routes speak of the caller alone", async () => {
    const owner = await signUp("Owner", "owner@beta.test");
    const made = await call("POST", "/api/workspaces", owner.token, { name: "Beta Works" });
    const org = (
      made.body as { workspace: { id: string; teams: { projects: { id: string }[] }[] } }
    ).workspace;
    const project = org.teams[0]?.projects[0]?.id as string;
    const outsider = await signUp("Outsider", "outsider@elsewhere.test");
    expect((await call("GET", "/api/workspaces", outsider.token)).body).toMatchObject({
      workspaces: [],
    });
    for (const path of [
      `/api/workspaces/${org.id}`,
      `/api/workspaces/${org.id}/members`,
      `/api/projects/${project}`,
      `/api/projects/${project}/sessions`,
      `/api/chat/${org.id}`,
      `/api/memory/${org.id}`,
    ])
      expect((await call("GET", path, outsider.token)).status, path).toBe(404);
    const usage = await call("GET", `/api/usage?org=${org.id}`, outsider.token);
    expect(usage.text).not.toContain("Beta");
    const search = await call("GET", `/api/search?q=Beta&org=${org.id}`, outsider.token);
    expect(search.text).not.toContain("Beta Works");
    const mine = await call("GET", "/api/account", outsider.token);
    expect(mine.text).not.toContain("owner@beta.test");
    expect(mine.text).not.toContain(org.id);
    // The owner's name change reaches the member list; nobody renames anyone else (there is
    // no route that names another account).
    expect(
      (await call("PUT", "/api/account", owner.token, { name: "  Olive  Owner " })).body,
    ).toMatchObject({
      account: { name: "Olive Owner" },
    });
    const members = await call("GET", `/api/workspaces/${org.id}/members`, owner.token);
    expect(members.body).toMatchObject({
      members: [{ id: owner.account.id, name: "Olive Owner", email: null }],
    });
    expect((await call("GET", "/api/me", owner.token)).body).toMatchObject({
      user: { name: "Olive Owner" },
    });

    // Invitations: an open link lets the outsider in; one bound to an address is refused,
    // because without a mailer nobody has shown they hold theirs.
    const bound = await call("POST", `/api/workspaces/${org.id}/invites`, owner.token, {
      email: "outsider@elsewhere.test",
    });
    const boundToken = (bound.body as { token: string }).token;
    expect((await call("GET", `/api/invites/${boundToken}`, outsider.token)).body).toMatchObject({
      forYou: false,
    });
    const refused = await call("POST", `/api/invites/${boundToken}/accept`, outsider.token);
    expect(refused.status).toBe(403);
    const open = await call("POST", `/api/workspaces/${org.id}/invites`, owner.token, {});
    const accepted = await call(
      "POST",
      `/api/invites/${(open.body as { token: string }).token}/accept`,
      outsider.token,
    );
    expect(accepted.status).toBe(200);
    expect((await call("GET", `/api/projects/${project}`, outsider.token)).status).toBe(200);
  });

  it("refuses a body that is too large or not an object, and a flood of sign-ups from one address", async () => {
    const big = await call("POST", "/api/account/signup", null, {
      name: "x".repeat(20_000),
      email: "big@x.test",
      password: PASSWORD,
    });
    expect(big.status).toBe(413);
    const res = await fetch(`${base}/api/account/signin`, { method: "POST", body: "[1,2]" });
    expect(res.status).toBe(400);
    expect((await call("GET", "/api/account/signin", null)).status).toBe(405);
    // A made-up x-forwarded-for does not buy a fresh allowance: this server trusts no proxy.
    let last = 0;
    for (let i = 0; i < 25 && last !== 429; i++)
      last = (
        await call(
          "POST",
          "/api/account/signup",
          null,
          { name: "Flood", email: `flood${i}@x.test`, password: PASSWORD },
          { "x-forwarded-for": `203.0.113.${i}` },
        )
      ).status;
    expect(last).toBe(429);
  }, 30_000);
});

describe("sign-up closed, a mailer configured", () => {
  it("lets an account be made only with an open invitation, and an invitation for an address in once it is proven", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-accounts-closed-"));
    roots.push(root);
    const mails: Mail[] = [];
    // The first person is let in while sign-up is open; then the same store is served closed.
    const opened = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      auth: { mode: "accounts" },
    });
    let base = `http://127.0.0.1:${await opened.listen(0)}`;
    const post = async (path: string, token: string | null, body: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as never };
    };
    const admin = (
      await post("/api/account/signup", null, {
        name: "Ada",
        email: "ada@acme.test",
        password: PASSWORD,
      })
    ).body as { token: string };
    const org = (
      (await post("/api/workspaces", admin.token, { name: "Acme" })).body as {
        workspace: { id: string };
      }
    ).workspace.id;
    await opened.close();

    const server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      auth: { mode: "accounts", signup: "closed" },
      mail: {
        from: "Henosis <no-reply@acme.test>",
        mailer: {
          send: async (m: Mail) => {
            mails.push(m);
          },
        },
      },
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    try {
      expect(await (await fetch(`${base}/api/auth`)).json()).toEqual({
        mode: "accounts",
        signup: "closed",
        mail: true,
      });
      // The account made before the restart is still here, and so is its session.
      expect(
        (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${admin.token}` } }))
          .status,
      ).toBe(200);
      const bo = { name: "Bo", email: "bo@acme.test", password: PASSWORD };
      const shut = await post("/api/account/signup", null, bo);
      expect(shut.status).toBe(403);
      expect((await post("/api/account/signup", null, { ...bo, invite: "made-up" })).status).toBe(
        403,
      );
      const bound = (
        await post(`/api/workspaces/${org}/invites`, admin.token, { email: "bo@acme.test" })
      ).body as { token: string };
      // The invitation names bo's address: nobody else makes an account with it.
      expect(
        (
          await post("/api/account/signup", null, {
            ...bo,
            email: "cy@acme.test",
            invite: bound.token,
          })
        ).status,
      ).toBe(403);
      const made = await post("/api/account/signup", null, { ...bo, invite: bound.token });
      expect(made.status).toBe(201);
      const boToken = (made.body as { token: string }).token;
      // Not yet proven: the invitation for his address is not his to accept.
      expect((await post(`/api/invites/${bound.token}/accept`, boToken, {})).status).toBe(403);
      const code = mails.at(-1)?.text.match(/\b(\d{6})\b/)?.[1] as string;
      expect(mails.at(-1)?.to).toEqual(["bo@acme.test"]);
      const wrong = await post("/api/account/verify", boToken, {
        code: code === "123456" ? "123457" : "123456",
      });
      expect(wrong.status).toBe(400);
      expect(wrong.body).toMatchObject({ field: "code" });
      const proven = await post("/api/account/verify", boToken, { code });
      expect(proven.body).toMatchObject({ account: { emailProven: true }, mail: true });
      expect((await post(`/api/invites/${bound.token}/accept`, boToken, {})).status).toBe(200);
      // A reset request answers the same for anyone, and mails only the account's address.
      const before = mails.length;
      expect(await post("/api/account/reset/request", null, { email: "nobody@acme.test" })).toEqual(
        { status: 200, body: { ok: true } },
      );
      expect(await post("/api/account/reset/request", null, { email: "bo@acme.test" })).toEqual({
        status: 200,
        body: { ok: true },
      });
      expect(mails.length).toBe(before + 1);
      const reset = mails.at(-1)?.text.match(/\b(\d{6})\b/)?.[1] as string;
      const next = "bo has a new password";
      expect(
        (
          await post("/api/account/reset", null, {
            email: "bo@acme.test",
            code: reset,
            password: next,
          })
        ).status,
      ).toBe(200);
      expect(
        (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${boToken}` } })).status,
      ).toBe(401);
      expect(
        (await post("/api/account/signin", null, { email: "bo@acme.test", password: next })).status,
      ).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("on a one-organisation server", () => {
  it("a new account lands in the default project, as a verified sign-up does under the other providers", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-accounts-shared-"));
    roots.push(root);
    const server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      auth: { mode: "accounts" },
    });
    const base = `http://127.0.0.1:${await server.listen(0)}`;
    try {
      const up = await fetch(`${base}/api/account/signup`, {
        method: "POST",
        body: JSON.stringify(ana),
      });
      const { token, account } = (await up.json()) as { token: string; account: { id: string } };
      const me = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } });
      expect(await me.json()).toMatchObject({
        user: { id: account.id, name: "Ana Moreau" },
        tenancy: "shared",
        projects: [{ projectId: "default" }],
      });
    } finally {
      await server.close();
    }
  });
});

describe("what was opened with a session ends with it", () => {
  it("closes the person's sockets when they sign out everywhere, and the old token opens none", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-accounts-sockets-"));
    roots.push(root);
    const server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      auth: { mode: "accounts" },
    });
    const base = `http://127.0.0.1:${await server.listen(0)}`;
    const post = async (path: string, token: string | null, body: unknown = {}) => {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: JSON.stringify(body),
      });
      return (await res.json()) as never;
    };
    try {
      const { token, account } = (await post("/api/account/signup", null, ana)) as {
        token: string;
        account: { id: string };
      };
      const made = (await post("/api/workspaces", token, { name: "Acme" })) as {
        workspace: { teams: { projects: { id: string }[] }[] };
      };
      const projectId = made.workspace.teams[0]?.projects[0]?.id as string;
      const open = (tk: string) => {
        const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
        const first = new Promise<{ type: string; message?: string }>((resolve, reject) => {
          ws.on("error", reject);
          ws.once("message", (raw) => resolve(JSON.parse(raw.toString())));
        });
        const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
        ws.on("open", () =>
          ws.send(
            JSON.stringify({
              type: "join",
              sessionId: "s-open",
              projectId,
              token: tk,
              actor: { id: account.id, kind: "human", name: "Ana" },
            }),
          ),
        );
        return { ws, first, closed };
      };
      const live = open(token);
      expect((await live.first).type).toBe("joined");
      await post("/api/account/signout-all", token);
      expect(await live.closed).toBe(1008);
      const again = open(token);
      expect((await again.first).message).toContain("unauthorized");
      again.ws.close();
    } finally {
      await server.close();
    }
  });

  it("writes nothing over accounts it could not read", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-accounts-broken-"));
    roots.push(root);
    writeFileSync(join(root, "accounts.json"), "{ not json");
    const lines: string[] = [];
    const accounts = new Accounts({ store: new FileStore(root), log: (l) => lines.push(l) });
    expect((await refusal(accounts.signUp(ana, "10.0.0.1"))).status).toBe(503);
    expect(readFileSync(join(root, "accounts.json"), "utf8")).toBe("{ not json");
    expect(lines.join("\n")).toContain("could not read");
  });
});
