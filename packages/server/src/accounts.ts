/**
 * Built-in accounts (docs/20_hosting.md, "Built-in accounts"): the server keeps its own people,
 * so it signs them in with no outside service. An account is an email, a name and a password;
 * a sign-in gives a session token the client sends as its bearer.
 *
 * What is kept, all through the store's documents so a folder and a database hold the same:
 *
 * - `accounts`: per account an opaque id, the email (trimmed, lower-cased, one account each),
 *   the name, the password as a scrypt hash with its own salt and its parameters beside it
 *   (`scrypt$N$r$p$salt$hash`, so the cost can be raised later and an older hash is rewritten
 *   at the next sign-in), whether the email was proven, and a pending six-digit code (its
 *   SHA-256 only, fifteen minutes, a few tries) to prove the email or to reset the password.
 * - `account-sessions`: per session the SHA-256 of its token (32 random bytes, answered once),
 *   the account, when it was made and last used, and when it ends (thirty days after its last
 *   use). A token is only ever made here, at a sign-in; one a client brings is looked up, never
 *   adopted.
 * - `account-resets`: one-time reset links an operator made with `henosis account reset`
 *   (the SHA-256 of the link's token, an hour). The command writes only this document, so it
 *   never replaces what a running server holds; the server reads it at the moment of use.
 *
 * Nothing here logs or answers a password, a hash, a code or a token after the one time a
 * token is shown. A wrong password and an unknown email are the same answer in the same time
 * (an unknown email is checked against a stand-in hash). The limits are counted in this
 * process, by the clock it was given.
 */
import {
  createHash,
  randomBytes,
  randomInt,
  scrypt as scryptCb,
  timingSafeEqual,
} from "node:crypto";
import type { Principal } from "./auth.js";
import type { LiveStore } from "./store/index.js";

export const ACCOUNTS_DOC = "accounts";
export const ACCOUNT_SESSIONS_DOC = "account-sessions";
export const ACCOUNT_RESETS_DOC = "account-resets";

/** The one sentence a failed sign-in says, whichever half was wrong. */
export const MISMATCH = "That email and password do not match.";
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
export const PASSWORD_RULE = `A password is at least ${PASSWORD_MIN} characters.`;
const CODE_WRONG = "That code is not right, or it has expired. Ask for a new one.";
const LINK_WRONG = "This reset link is not valid any more. Ask for a new one.";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The cost a new hash is made with. N is a power of two; 2^15 is the floor. */
export const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32, saltBytes: 16 } as const;
/** The most a stored hash may ask of this process (a damaged document must not stall it). */
const SCRYPT_MAX_N = 1 << 20;

export interface AccountLimits {
  /** Sign-in attempts from one client address in `signInWindowMs`. */
  signInPerAddress: number;
  /** Sign-in attempts on one email, from anywhere, in `signInWindowMs`. */
  signInPerEmail: number;
  signInWindowMs: number;
  /** Wrong passwords (one email from one address) before a wait begins. */
  freeFailures: number;
  /** The first wait; it doubles with every further failure, up to `maxWaitMs`. */
  firstWaitMs: number;
  maxWaitMs: number;
  /** Sign-ups from one client address an hour. */
  signUpPerAddress: number;
  /** Reset requests an hour: for one email, and from one address. */
  resetPerEmail: number;
  resetPerAddress: number;
  /** How many accounts this server keeps, and how many sessions one account. */
  maxAccounts: number;
  maxSessionsPerAccount: number;
  /** Passwords being hashed at once (each takes 32 MB for a moment). */
  maxHashing: number;
  sessionTtlMs: number;
  codeTtlMs: number;
  codeTries: number;
  /** Codes mailed to one account an hour, and the pause between two. */
  codesPerHour: number;
  codePauseMs: number;
  resetLinkTtlMs: number;
}

export const DEFAULT_ACCOUNT_LIMITS: AccountLimits = {
  signInPerAddress: 30,
  signInPerEmail: 20,
  signInWindowMs: 15 * MINUTE,
  freeFailures: 3,
  firstWaitMs: 5_000,
  maxWaitMs: 15 * MINUTE,
  signUpPerAddress: 20,
  resetPerEmail: 3,
  resetPerAddress: 10,
  maxAccounts: 5000,
  maxSessionsPerAccount: 10,
  maxHashing: 4,
  sessionTtlMs: 30 * DAY,
  codeTtlMs: 15 * MINUTE,
  codeTries: 5,
  codesPerHour: 5,
  codePauseMs: MINUTE,
  resetLinkTtlMs: HOUR,
};

/** The slice of a mailer accounts need (packages/email's `Mailer` fits it). */
export interface AccountMailer {
  send(email: { from: string; to: string[]; subject: string; text: string }): Promise<unknown>;
}

/** A refusal with the status the route answers and, where one field is at fault, its name. */
export class AccountError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 503,
    message: string,
    readonly field?: "name" | "email" | "password" | "current" | "code" | undefined,
    /** Seconds until trying again makes sense (429). */
    readonly retryAfter?: number | undefined,
  ) {
    super(message);
    this.name = "AccountError";
  }
}

interface PendingCode {
  /** SHA-256 of the account id and the six digits. */
  hash: string;
  expiresAt: number;
  tries: number;
}

interface Account {
  id: string;
  email: string;
  name: string;
  /** `scrypt$N$r$p$salt$hash`, salt and hash in base64url. */
  hash: string;
  createdAt: number;
  /** When the person showed they hold the address (a mailed code), or null. */
  emailProvenAt: number | null;
  verify?: PendingCode | undefined;
  reset?: PendingCode | undefined;
}

interface Session {
  /** SHA-256 of the token, hex. */
  hash: string;
  accountId: string;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

/** An account as the API answers it: never the hash, a code or a session. */
export interface AccountView {
  id: string;
  name: string;
  email: string;
  emailProven: boolean;
  /** A code was mailed and waits to be entered. */
  codePending: boolean;
  sessions: number;
}

export interface AccountsOptions {
  store: LiveStore;
  now?: (() => number) | undefined;
  /** `closed`: a new account needs an invitation link (the route checks it). */
  signup?: "open" | "closed" | undefined;
  /** With a mailer and a sender, emails are proven by a code and a password is reset by one. */
  mailer?: AccountMailer | null | undefined;
  mailFrom?: string | undefined;
  limits?: Partial<AccountLimits> | undefined;
  log?: ((line: string) => void) | undefined;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** An email as accounts keep it, or null when it is not one. */
export function cleanEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length > 254) return null;
  const at = email.lastIndexOf("@");
  if (at < 1 || at > 64) return null;
  const ok =
    /^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
  return ok.test(email) ? email : null;
}

/** A display name: one line, no control characters, at most 80 characters; null when empty. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is taken out
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return name && [...name].length <= 80 ? name : null;
}

/** Why a password is refused for this email, or null when it may be used. */
export function passwordProblem(password: unknown, email: string): string | null {
  if (typeof password !== "string") return PASSWORD_RULE;
  const length = [...password].length;
  if (length < PASSWORD_MIN) return PASSWORD_RULE;
  if (length > PASSWORD_MAX) return `A password is at most ${PASSWORD_MAX} characters.`;
  if (password.trim().toLowerCase() === email) return "Your email cannot be your password.";
  return null;
}

function scrypt(
  password: string,
  salt: Buffer,
  cost: { N: number; r: number; p: number; keylen: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(
      password.normalize("NFKC"),
      salt,
      cost.keylen,
      { N: cost.N, r: cost.r, p: cost.p, maxmem: 256 * cost.N * cost.r },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

/** Hash a password with a fresh salt; the parameters travel with the hash. */
export async function hashPassword(
  password: string,
  cost: { N: number; r: number; p: number } = SCRYPT,
): Promise<string> {
  const salt = randomBytes(SCRYPT.saltBytes);
  const key = await scrypt(password, salt, { ...cost, keylen: SCRYPT.keylen });
  return `scrypt$${cost.N}$${cost.r}$${cost.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

function parseHash(stored: string) {
  const [scheme, n, r, p, salt, key] = stored.split("$");
  const N = Number(n);
  const R = Number(r);
  const P = Number(p);
  if (scheme !== "scrypt" || !salt || !key) return null;
  if (!Number.isInteger(N) || N < 2 || N > SCRYPT_MAX_N || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(R) || R < 1 || R > 32 || !Number.isInteger(P) || P < 1 || P > 16)
    return null;
  return {
    N,
    r: R,
    p: P,
    salt: Buffer.from(salt, "base64url"),
    key: Buffer.from(key, "base64url"),
  };
}

/** Whether a password is the one a stored hash was made from; compared in constant time. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const h = parseHash(stored);
  if (!h || h.key.length === 0) return false;
  const key = await scrypt(password, h.salt, { N: h.N, r: h.r, p: h.p, keylen: h.key.length });
  return key.length === h.key.length && timingSafeEqual(key, h.key);
}

/** Whether a stored hash was made with less than today's cost. */
export function needsRehash(stored: string): boolean {
  const h = parseHash(stored);
  return !h || h.N < SCRYPT.N || h.r < SCRYPT.r || h.p < SCRYPT.p;
}

/**
 * The address limits are counted by: an IPv4 address as it is; an IPv6 address by its /64 (one
 * subscriber holds a whole one, so counting each address would count nothing).
 */
export function addressBucket(raw: string | null | undefined): string {
  let a = (raw ?? "").trim().toLowerCase();
  if (!a) return "unknown";
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = a.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1] as string;
  if (!a.includes(":")) return a.slice(0, 64);
  const [head = "", tail = ""] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = a.includes("::")
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  return `${full
    .slice(0, 4)
    .map((g) => (g as string).replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** So many takes per key in a window; the window starts at a key's first take. */
class Window {
  private readonly seen = new Map<string, { count: number; start: number }>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Null when the take is allowed, else how long until the window ends (ms). */
  take(key: string, now: number): number | null {
    let w = this.seen.get(key);
    if (!w || now - w.start >= this.windowMs) {
      if (this.seen.size >= 20_000) this.sweep(now);
      w = { count: 0, start: now };
      this.seen.set(key, w);
    }
    if (w.count >= this.max) return w.start + this.windowMs - now;
    w.count += 1;
    return null;
  }

  private sweep(now: number): void {
    for (const [k, w] of this.seen) if (now - w.start >= this.windowMs) this.seen.delete(k);
    // Still full of live windows: the oldest go, so the table itself stays bounded.
    for (const k of this.seen.keys()) {
      if (this.seen.size < 20_000) break;
      this.seen.delete(k);
    }
  }
}

/** A wait that grows with consecutive failures and is forgotten after a quiet day. */
class Backoff {
  private readonly seen = new Map<string, { failures: number; until: number; at: number }>();
  constructor(private readonly limits: AccountLimits) {}

  /** How long this key still waits (ms); 0 when it may try. */
  wait(key: string, now: number): number {
    const b = this.seen.get(key);
    return b ? Math.max(0, b.until - now) : 0;
  }

  fail(key: string, now: number): void {
    let b = this.seen.get(key);
    if (!b || now - b.at > DAY) {
      if (this.seen.size >= 20_000)
        for (const [k, v] of this.seen) if (now - v.at > DAY) this.seen.delete(k);
      if (this.seen.size >= 20_000) this.seen.delete(this.seen.keys().next().value as string);
      b = { failures: 0, until: 0, at: now };
      this.seen.set(key, b);
    }
    b.failures += 1;
    b.at = now;
    const over = b.failures - this.limits.freeFailures;
    if (over > 0)
      b.until = now + Math.min(this.limits.maxWaitMs, this.limits.firstWaitMs * 2 ** (over - 1));
  }

  clear(key: string): void {
    this.seen.delete(key);
  }
}

function waitWords(ms: number): string {
  const s = Math.ceil(ms / 1000);
  if (s < 90) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.ceil(s / 60);
  return `${m} minutes`;
}

function tooMany(ms: number): AccountError {
  return new AccountError(
    429,
    `Too many attempts. Try again in ${waitWords(ms)}.`,
    undefined,
    Math.ceil(ms / 1000),
  );
}

function pendingOf(v: unknown): PendingCode | undefined {
  if (!isRecord(v) || typeof v.hash !== "string" || typeof v.expiresAt !== "number")
    return undefined;
  return { hash: v.hash, expiresAt: v.expiresAt, tries: typeof v.tries === "number" ? v.tries : 0 };
}

export class Accounts {
  readonly signup: "open" | "closed";
  private readonly store: LiveStore;
  private readonly now: () => number;
  private readonly limits: AccountLimits;
  private readonly mailer: AccountMailer | null;
  private readonly mailFrom: string;
  private readonly log: (line: string) => void;
  private byId = new Map<string, Account>();
  private byEmail = new Map<string, Account>();
  private sessions = new Map<string, Session>();
  /** When the sessions document was last written: a session's last use is written hourly at most. */
  private sessionsWrittenAt = 0;
  private hashing = 0;
  /** The documents could not be read: nothing is written over them until they can be. */
  private unreadable = false;
  private standIn: Promise<string> | null = null;
  private readonly signInByAddress: Window;
  private readonly signInByEmail: Window;
  private readonly signUps: Window;
  private readonly resetsByEmail: Window;
  private readonly resetsByAddress: Window;
  private readonly codesSent: Window;
  private readonly failures: Backoff;
  private readonly lastCodeAt = new Map<string, number>();

  constructor(opts: AccountsOptions) {
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
    this.signup = opts.signup ?? "open";
    this.limits = { ...DEFAULT_ACCOUNT_LIMITS, ...opts.limits };
    this.mailer = opts.mailer && opts.mailFrom ? opts.mailer : null;
    this.mailFrom = opts.mailFrom ?? "";
    this.log = opts.log ?? (() => {});
    const l = this.limits;
    this.signInByAddress = new Window(l.signInPerAddress, l.signInWindowMs);
    this.signInByEmail = new Window(l.signInPerEmail, l.signInWindowMs);
    this.signUps = new Window(l.signUpPerAddress, HOUR);
    this.resetsByEmail = new Window(l.resetPerEmail, HOUR);
    this.resetsByAddress = new Window(l.resetPerAddress, HOUR);
    this.codesSent = new Window(l.codesPerHour, HOUR);
    this.failures = new Backoff(l);
    this.reload();
  }

  /** Whether emails can be proven and passwords reset by a mailed code here. */
  get mail(): boolean {
    return this.mailer !== null;
  }

  get count(): number {
    return this.byId.size;
  }

  /** Read both documents again (another process of a shared store wrote them). */
  reload(): void {
    const byId = new Map<string, Account>();
    const byEmail = new Map<string, Account>();
    const sessions = new Map<string, Session>();
    try {
      const doc = this.store.readDoc(ACCOUNTS_DOC);
      for (const a of isRecord(doc) && Array.isArray(doc.accounts) ? doc.accounts : []) {
        if (!isRecord(a)) continue;
        const { id, email, name, hash } = a;
        if (typeof id !== "string" || typeof email !== "string" || typeof hash !== "string")
          continue;
        const account: Account = {
          id,
          email,
          name: typeof name === "string" && name ? name : email,
          hash,
          createdAt: typeof a.createdAt === "number" ? a.createdAt : 0,
          emailProvenAt: typeof a.emailProvenAt === "number" ? a.emailProvenAt : null,
          verify: pendingOf(a.verify),
          reset: pendingOf(a.reset),
        };
        byId.set(id, account);
        byEmail.set(email, account);
      }
      const sdoc = this.store.readDoc(ACCOUNT_SESSIONS_DOC);
      for (const s of isRecord(sdoc) && Array.isArray(sdoc.sessions) ? sdoc.sessions : []) {
        if (!isRecord(s) || typeof s.hash !== "string" || typeof s.accountId !== "string") continue;
        if (typeof s.expiresAt !== "number" || !byId.has(s.accountId)) continue;
        sessions.set(s.hash, {
          hash: s.hash,
          accountId: s.accountId,
          createdAt: typeof s.createdAt === "number" ? s.createdAt : 0,
          lastUsedAt: typeof s.lastUsedAt === "number" ? s.lastUsedAt : 0,
          expiresAt: s.expiresAt,
        });
      }
    } catch (err) {
      // A document that cannot be read changes nothing held in memory and is never written
      // over: sign-ups and sign-ins are refused until it reads again, and the log says why.
      this.unreadable = true;
      this.log(`accounts: could not read: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.unreadable = false;
    this.byId = byId;
    this.byEmail = byEmail;
    this.sessions = sessions;
  }

  private writable(): void {
    if (this.unreadable)
      throw new AccountError(503, "The server could not read its accounts. Try again later.");
  }

  private persistAccounts(): void {
    this.writable();
    this.store.writeDoc(ACCOUNTS_DOC, {
      accounts: [...this.byId.values()].map((a) => ({
        id: a.id,
        email: a.email,
        name: a.name,
        hash: a.hash,
        createdAt: a.createdAt,
        emailProvenAt: a.emailProvenAt,
        ...(a.verify ? { verify: a.verify } : {}),
        ...(a.reset ? { reset: a.reset } : {}),
      })),
    });
  }

  private persistSessions(): void {
    this.writable();
    const now = this.now();
    for (const [hash, s] of this.sessions) if (s.expiresAt <= now) this.sessions.delete(hash);
    this.sessionsWrittenAt = now;
    this.store.writeDoc(ACCOUNT_SESSIONS_DOC, { sessions: [...this.sessions.values()] });
  }

  view(accountId: string): AccountView | null {
    const a = this.byId.get(accountId);
    if (!a) return null;
    const now = this.now();
    let sessions = 0;
    for (const s of this.sessions.values())
      if (s.accountId === a.id && s.expiresAt > now) sessions += 1;
    return {
      id: a.id,
      name: a.name,
      email: a.email,
      emailProven: a.emailProvenAt !== null,
      codePending: Boolean(a.verify && a.verify.expiresAt > now),
      sessions,
    };
  }

  /** The address an account proved with a mailed code; null when it proved none, or is no account. */
  provenEmail(accountId: string): string | null {
    const a = this.byId.get(accountId);
    return a && a.emailProvenAt !== null ? a.email : null;
  }

  /** Whether an account is kept for this email (the reset command asks). */
  has(email: string): boolean {
    return this.byEmail.has(email);
  }

  /** One password being hashed more; refused when the process is already at its limit. */
  private async hashed<T>(work: () => Promise<T>): Promise<T> {
    if (this.hashing >= this.limits.maxHashing)
      throw new AccountError(503, "The server is busy. Try again in a moment.", undefined, 2);
    this.hashing += 1;
    try {
      return await work();
    } finally {
      this.hashing -= 1;
    }
  }

  private principalOf(a: Account): Principal {
    return {
      userId: a.id,
      name: a.name,
      // The address is the person's only once a mailed code showed they hold it.
      email: a.emailProvenAt !== null ? a.email : null,
      groups: [],
      verified: true,
    };
  }

  /**
   * The person a session token names, or null for a token that is unknown, revoked or past
   * its end. A use moves the end thirty days on.
   */
  principalOfToken(token: string): Principal | null {
    const found = this.sessionOfToken(token);
    return found ? this.principalOf(found.account) : null;
  }

  /** The account and session behind a token (the routes that change the account use it). */
  sessionOfToken(token: string): { account: Account; session: Session } | null {
    if (!token || token.length > 128) return null;
    const session = this.sessions.get(sha256(token));
    if (!session) return null;
    const now = this.now();
    const account = this.byId.get(session.accountId);
    if (!account || session.expiresAt <= now) return null;
    session.lastUsedAt = now;
    session.expiresAt = now + this.limits.sessionTtlMs;
    if (!this.unreadable && now - this.sessionsWrittenAt >= HOUR) this.persistSessions();
    return { account, session };
  }

  /** A new session for an account: the token is answered here and nowhere else. */
  private openSession(account: Account): string {
    const now = this.now();
    const mine = [...this.sessions.values()]
      .filter((s) => s.accountId === account.id)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    // At the ceiling the session used longest ago ends, so a new sign-in is never refused.
    while (mine.length >= this.limits.maxSessionsPerAccount) {
      const oldest = mine.shift();
      if (oldest) this.sessions.delete(oldest.hash);
    }
    const token = randomBytes(32).toString("base64url");
    this.sessions.set(sha256(token), {
      hash: sha256(token),
      accountId: account.id,
      createdAt: now,
      lastUsedAt: now,
      expiresAt: now + this.limits.sessionTtlMs,
    });
    this.persistSessions();
    return token;
  }

  /**
   * Make an account and sign it in. `address` is the client address the limits count by.
   * `beforeWrite` runs after the password was hashed and before anything is checked for the
   * last time and written (a shared store is read again there).
   */
  async signUp(
    input: { name?: unknown; email?: unknown; password?: unknown },
    address: string,
    beforeWrite?: () => Promise<void>,
  ): Promise<{ token: string; account: AccountView }> {
    const name = cleanName(input.name);
    if (!name) throw new AccountError(400, "Give your name.", "name");
    const email = cleanEmail(input.email);
    if (!email) throw new AccountError(400, "That does not look like an email address.", "email");
    const problem = passwordProblem(input.password, email);
    if (problem) throw new AccountError(400, problem, "password");
    const wait = this.signUps.take(addressBucket(address), this.now());
    if (wait !== null)
      throw new AccountError(
        429,
        `Too many new accounts from here. Try again in ${waitWords(wait)}.`,
        undefined,
        Math.ceil(wait / 1000),
      );
    const taken = () => {
      if (this.byEmail.has(email))
        throw new AccountError(409, "That email already has an account. Sign in instead.", "email");
      if (this.byId.size >= this.limits.maxAccounts)
        throw new AccountError(503, "This server is not taking new accounts right now.");
    };
    taken();
    const hash = await this.hashed(() => hashPassword(input.password as string));
    await beforeWrite?.();
    // The hash took a moment: the email and the ceiling are checked again as things are now.
    taken();
    let id = `u_${randomBytes(10).toString("hex")}`;
    while (this.byId.has(id)) id = `u_${randomBytes(10).toString("hex")}`;
    const account: Account = {
      id,
      email,
      name,
      hash,
      createdAt: this.now(),
      emailProvenAt: null,
    };
    this.byId.set(id, account);
    this.byEmail.set(email, account);
    if (this.mailer) this.sendCode(account, "verify");
    this.persistAccounts();
    const token = this.openSession(account);
    this.log(`accounts: ${id} signed up`);
    return { token, account: this.view(id) as AccountView };
  }

  /** Sign in with an email and a password; the same refusal for a wrong one and an unknown one. */
  async signIn(
    input: { email?: unknown; password?: unknown },
    address: string,
  ): Promise<{ token: string; account: AccountView }> {
    const now = this.now();
    const bucket = addressBucket(address);
    // What was typed is what is counted, whether or not an account answers to it.
    const typed =
      typeof input.email === "string" ? input.email.trim().toLowerCase().slice(0, 254) : "";
    const password = typeof input.password === "string" ? input.password : "";
    const byAddress = this.signInByAddress.take(bucket, now);
    if (byAddress !== null) throw tooMany(byAddress);
    const pair = `${typed}\n${bucket}`;
    const waiting = this.failures.wait(pair, now);
    if (waiting > 0) throw tooMany(waiting);
    const byEmail = this.signInByEmail.take(typed, now);
    if (byEmail !== null) throw tooMany(byEmail);
    const email = cleanEmail(typed);
    const known = email ? (this.byEmail.get(email) ?? null) : null;
    // An unknown email is checked against a stand-in, so both refusals take as long.
    if (!this.standIn) this.standIn = hashPassword(randomBytes(18).toString("base64url"));
    const stored = known?.hash ?? (await this.standIn);
    const fits = password.length > 0 && [...password].length <= PASSWORD_MAX;
    const ok = await this.hashed(() => verifyPassword(fits ? password : "-", stored));
    // The check took a moment: the account is read again as it is now.
    const account = known ? (this.byId.get(known.id) ?? null) : null;
    if (!ok || !fits || !account || account.hash !== stored) {
      this.failures.fail(pair, this.now());
      throw new AccountError(401, MISMATCH);
    }
    this.failures.clear(pair);
    if (needsRehash(account.hash)) {
      account.hash = await this.hashed(() => hashPassword(password));
      this.persistAccounts();
    }
    const token = this.openSession(account);
    return { token, account: this.view(account.id) as AccountView };
  }

  /** End one session (sign out). */
  signOut(token: string): void {
    if (this.sessions.delete(sha256(token))) this.persistSessions();
  }

  /** End every session of an account, or every one but `keep` (a session's token hash). */
  private endSessions(accountId: string, keep?: string): number {
    let ended = 0;
    for (const [hash, s] of this.sessions)
      if (s.accountId === accountId && hash !== keep) {
        this.sessions.delete(hash);
        ended += 1;
      }
    this.persistSessions();
    return ended;
  }

  /** Sign out everywhere: every session of the account ends, this one included. */
  signOutEverywhere(accountId: string): number {
    return this.endSessions(accountId);
  }

  rename(accountId: string, rawName: unknown): AccountView {
    const a = this.byId.get(accountId);
    if (!a) throw new AccountError(401, "Sign in again.");
    const name = cleanName(rawName);
    if (!name) throw new AccountError(400, "Give your name.", "name");
    a.name = name;
    this.persistAccounts();
    return this.view(a.id) as AccountView;
  }

  /**
   * Change the password. The current one is asked for again (a session left open on a desk
   * is not enough), and every other session ends.
   */
  async changePassword(
    token: string,
    input: { current?: unknown; next?: unknown },
    address: string,
  ): Promise<{ ended: number }> {
    const found = this.sessionOfToken(token);
    if (!found) throw new AccountError(401, "Sign in again.");
    const id = found.account.id;
    const pair = `${found.account.email}\n${addressBucket(address)}`;
    const waiting = this.failures.wait(pair, this.now());
    if (waiting > 0) throw tooMany(waiting);
    const problem = passwordProblem(input.next, found.account.email);
    if (problem) throw new AccountError(400, problem, "password");
    const current = typeof input.current === "string" ? input.current.slice(0, 1024) : "";
    const stored = found.account.hash;
    const ok = await this.hashed(() => verifyPassword(current || "-", stored));
    if (!ok || !current) {
      this.failures.fail(pair, this.now());
      throw new AccountError(401, "That is not your current password.", "current");
    }
    const hash = await this.hashed(() => hashPassword(input.next as string));
    const account = this.byId.get(id);
    // Changed or gone while the hashes were made: nothing is written over it.
    if (!account || account.hash !== stored) throw new AccountError(401, "Sign in again.");
    account.hash = hash;
    delete account.reset;
    this.persistAccounts();
    return { ended: this.endSessions(id, found.session.hash) };
  }

  // ---- codes by mail ---------------------------------------------------------------------

  /** Mail a fresh six-digit code and keep its hash; the code itself is kept nowhere. */
  private sendCode(account: Account, purpose: "verify" | "reset"): void {
    const mailer = this.mailer;
    if (!mailer) return;
    const now = this.now();
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    account[purpose] = {
      hash: sha256(`${account.id}:${purpose}:${code}`),
      expiresAt: now + this.limits.codeTtlMs,
      tries: 0,
    };
    this.lastCodeAt.set(account.id, now);
    const minutes = Math.round(this.limits.codeTtlMs / MINUTE);
    const text =
      purpose === "verify"
        ? `Your Henosis code is ${code}.\n\nEnter it in Henosis to confirm this email address. It works for ${minutes} minutes.\n\nIf you did not make a Henosis account, ignore this mail.\n`
        : `Your Henosis password reset code is ${code}.\n\nEnter it on the sign-in page with a new password. It works for ${minutes} minutes.\n\nIf you did not ask for it, ignore this mail: your password is unchanged.\n`;
    mailer
      .send({
        from: this.mailFrom,
        to: [account.email],
        subject: purpose === "verify" ? "Your Henosis code" : "Your Henosis password reset code",
        text,
      })
      .catch((err: unknown) => {
        this.log(
          `accounts: mail to ${account.id} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /** Whether a typed code is the pending one; a wrong try is counted, and five end the code. */
  private codeFits(account: Account, purpose: "verify" | "reset", raw: unknown): boolean {
    const pending = account[purpose];
    const code = typeof raw === "string" ? raw.replace(/\s+/g, "") : "";
    if (!pending || pending.expiresAt <= this.now() || pending.tries >= this.limits.codeTries)
      return false;
    const given = Buffer.from(sha256(`${account.id}:${purpose}:${code}`), "hex");
    const kept = Buffer.from(pending.hash, "hex");
    if (/^\d{6}$/.test(code) && given.length === kept.length && timingSafeEqual(given, kept))
      return true;
    pending.tries += 1;
    this.persistAccounts();
    return false;
  }

  /** Mail the confirmation code again: a minute apart, a few an hour. */
  resendCode(accountId: string): void {
    const a = this.byId.get(accountId);
    if (!a) throw new AccountError(401, "Sign in again.");
    if (!this.mailer) throw new AccountError(404, "This server does not send mail.");
    if (a.emailProvenAt !== null) throw new AccountError(409, "Your email is already confirmed.");
    const now = this.now();
    const since = now - (this.lastCodeAt.get(a.id) ?? Number.NEGATIVE_INFINITY);
    const pause = this.limits.codePauseMs - since;
    if (pause > 0)
      throw new AccountError(
        429,
        `A code was sent a moment ago. Ask again in ${waitWords(pause)}.`,
        undefined,
        Math.ceil(pause / 1000),
      );
    const wait = this.codesSent.take(a.id, now);
    if (wait !== null)
      throw new AccountError(
        429,
        `Enough codes for now. Ask again in ${waitWords(wait)}.`,
        undefined,
        Math.ceil(wait / 1000),
      );
    this.sendCode(a, "verify");
    this.persistAccounts();
  }

  /** Enter the mailed code: the email is proven from then on. */
  confirmEmail(accountId: string, code: unknown): AccountView {
    const a = this.byId.get(accountId);
    if (!a) throw new AccountError(401, "Sign in again.");
    if (a.emailProvenAt === null) {
      if (!this.codeFits(a, "verify", code)) throw new AccountError(400, CODE_WRONG, "code");
      a.emailProvenAt = this.now();
      delete a.verify;
      this.persistAccounts();
    }
    return this.view(a.id) as AccountView;
  }

  /**
   * Ask for a reset code by mail. The answer is the same whether or not the email has an
   * account; nothing is sent to an address without one.
   */
  requestReset(rawEmail: unknown, address: string): void {
    if (!this.mailer)
      throw new AccountError(404, "Ask whoever runs this server to reset it.", "email");
    const now = this.now();
    const typed = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase().slice(0, 254) : "";
    const byAddress = this.resetsByAddress.take(addressBucket(address), now);
    if (byAddress !== null) throw tooMany(byAddress);
    // Past the per-email limit nothing more is sent, and the answer does not change.
    if (this.resetsByEmail.take(typed, now) !== null) return;
    const a = this.byEmail.get(typed);
    if (!a) return;
    this.sendCode(a, "reset");
    this.persistAccounts();
  }

  /**
   * Set a new password with the mailed code. Holding the code shows the address is theirs.
   * Answers the account's id (its sockets are closed by the route).
   */
  async resetWithCode(
    input: { email?: unknown; code?: unknown; password?: unknown },
    address: string,
  ): Promise<string> {
    const now = this.now();
    const byAddress = this.signInByAddress.take(addressBucket(address), now);
    if (byAddress !== null) throw tooMany(byAddress);
    const email = cleanEmail(input.email) ?? "";
    const problem = passwordProblem(input.password, email);
    if (problem) throw new AccountError(400, problem, "password");
    const a = this.byEmail.get(email);
    if (!a || !this.codeFits(a, "reset", input.code))
      throw new AccountError(400, CODE_WRONG, "code");
    // The code is spent before the hash is made, so it cannot be used twice at once.
    delete a.reset;
    this.persistAccounts();
    const hash = await this.hashed(() => hashPassword(input.password as string));
    const account = this.byId.get(a.id);
    if (!account) throw new AccountError(400, CODE_WRONG, "code");
    account.hash = hash;
    account.emailProvenAt = account.emailProvenAt ?? this.now();
    delete account.verify;
    this.persistAccounts();
    this.endSessions(account.id);
    this.log(`accounts: ${account.id} reset their password by a mailed code`);
    return account.id;
  }

  // ---- reset links an operator makes ------------------------------------------------------

  private resets(): { tokenHash: string; accountId: string; expiresAt: number }[] {
    const doc = this.store.readDoc(ACCOUNT_RESETS_DOC);
    const list = isRecord(doc) && Array.isArray(doc.resets) ? doc.resets : [];
    return list.filter(
      (r): r is { tokenHash: string; accountId: string; expiresAt: number } =>
        isRecord(r) &&
        typeof r.tokenHash === "string" &&
        typeof r.accountId === "string" &&
        typeof r.expiresAt === "number",
    );
  }

  /**
   * A one-time reset link's token for an email, or null when no account has it. Only the
   * token's hash is written, to a document of its own. `henosis account reset` calls this
   * beside a running server.
   */
  createResetToken(rawEmail: string): string | null {
    const a = this.byEmail.get(cleanEmail(rawEmail) ?? "");
    if (!a) return null;
    const now = this.now();
    const token = randomBytes(32).toString("base64url");
    const live = this.resets().filter((r) => r.expiresAt > now && r.accountId !== a.id);
    live.push({
      tokenHash: sha256(token),
      accountId: a.id,
      expiresAt: now + this.limits.resetLinkTtlMs,
    });
    this.store.writeDoc(ACCOUNT_RESETS_DOC, { resets: live });
    return token;
  }

  /** Set a new password with an operator's link; the link works once and every session ends. */
  async resetWithToken(
    input: { token?: unknown; password?: unknown },
    address: string,
  ): Promise<string> {
    const byAddress = this.signInByAddress.take(addressBucket(address), this.now());
    if (byAddress !== null) throw tooMany(byAddress);
    const token = typeof input.token === "string" ? input.token.slice(0, 128) : "";
    const find = () => {
      const now = this.now();
      const r = this.resets().find((x) => x.tokenHash === sha256(token) && x.expiresAt > now);
      const a = r ? this.byId.get(r.accountId) : undefined;
      if (!token || !r || !a) throw new AccountError(400, LINK_WRONG);
      return a;
    };
    const problem = passwordProblem(input.password, find().email);
    if (problem) throw new AccountError(400, problem, "password");
    const hash = await this.hashed(() => hashPassword(input.password as string));
    // The link is looked up again and spent in the same breath as the password is written.
    const account = find();
    this.store.writeDoc(ACCOUNT_RESETS_DOC, {
      resets: this.resets().filter((r) => r.tokenHash !== sha256(token)),
    });
    account.hash = hash;
    delete account.reset;
    this.persistAccounts();
    this.endSessions(account.id);
    this.log(`accounts: ${account.id} reset their password by an operator's link`);
    return account.id;
  }
}
