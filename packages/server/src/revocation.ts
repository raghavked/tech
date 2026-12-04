/**
 * A company sign-in that ended before its token did (docs/07_security_and_compliance.md,
 * "Revocation"). A token the provider signed stays valid by its own word until it expires; two
 * things a provider offers say sooner that it should not be believed, and one rule covers the
 * person who simply never comes back:
 *
 * - `Revocations`: what an OpenID Connect back-channel logout said (a signed logout token
 *   names a person, a session, or both) and what token introspection said of one token. A
 *   token a logout covers, or one the provider called inactive, is refused from then on by
 *   `Auth.verify`, on every request and every socket. The logouts are the store document
 *   `oidc-revocations`, so a restart and a standby refuse the same tokens.
 * - `SeenLog`: the day each person last showed a valid token, in documents of its own
 *   (`sso-seen.<xx>`, small ones, by the person's id). A person whose places come from
 *   directory groups and who has shown no valid token for a set number of days loses what the
 *   groups gave until they sign in again (server.ts `sweepAbsent`): the directory may have
 *   taken them out, and nothing else would ever say so.
 */
import { createHash } from "node:crypto";
import type { TokenDetails } from "./auth.js";
import type { LiveStore } from "./store/index.js";

export const REVOCATIONS_DOC = "oidc-revocations";
export const SEEN_PREFIX = "sso-seen.";
/** How long a logout is remembered: longer than any ID token a provider signs lives. */
export const REVOCATION_KEEP_SECONDS = 30 * 24 * 60 * 60;
/** How old a logout token may be when it arrives, and how far ahead its clock may run. */
export const LOGOUT_MAX_AGE_SECONDS = 10 * 60;
export const LOGOUT_SKEW_SECONDS = 60;
/** The event a logout token carries (OpenID Connect Back-Channel Logout 1.0, 2.4). */
export const LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";
/** Days without a valid token after which what directory groups gave a person is taken back. */
export const DEFAULT_ABSENT_DAYS = 7;

const DAY_MS = 86_400_000;

interface RevocationsFile {
  /** By the token's subject: tokens issued at or before this second are refused. */
  subs: Record<string, number>;
  /** By the provider's session id: when the logout arrived, in seconds. */
  sids: Record<string, number>;
  /** Logout tokens already taken in, by their `jti`, with when: one is never taken twice. */
  jtis: Record<string, number>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

function numbers(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(v)) return out;
  for (const [k, n] of Object.entries(v))
    if (typeof n === "number" && Number.isFinite(n)) out[k] = n;
  return out;
}

export class Revocations {
  private file: RevocationsFile = { subs: {}, sids: {}, jtis: {} };
  /** Tokens the provider called inactive, by their hash, with the second they stop mattering. */
  private readonly inactive = new Map<string, number>();

  constructor(
    private readonly store: LiveStore,
    private readonly now: () => number = Date.now,
  ) {
    this.reload();
  }

  /** Read the logouts again (another process of a shared store took one in). */
  reload(): void {
    const doc = this.store.readDoc(REVOCATIONS_DOC);
    this.file = isRecord(doc)
      ? { subs: numbers(doc.subs), sids: numbers(doc.sids), jtis: numbers(doc.jtis) }
      : { subs: {}, sids: {}, jtis: {} };
  }

  private seconds(): number {
    return Math.floor(this.now() / 1000);
  }

  private prune(): void {
    const old = this.seconds() - REVOCATION_KEEP_SECONDS;
    for (const map of [this.file.subs, this.file.sids, this.file.jtis])
      for (const [k, at] of Object.entries(map)) if (at < old) delete map[k];
  }

  /**
   * Take in a logout: with a session id, that session's tokens are refused; without one,
   * every token of the person issued up to the logout. False when this logout token was taken
   * in before (the same `jti`): nothing changes then.
   */
  logout(input: { sub: string | null; sid: string | null; iat: number; jti: string }): boolean {
    if (this.file.jtis[input.jti] !== undefined) return false;
    this.prune();
    const at = this.seconds();
    this.file.jtis[input.jti] = at;
    if (input.sid) this.file.sids[input.sid] = at;
    else if (input.sub)
      this.file.subs[input.sub] = Math.max(this.file.subs[input.sub] ?? 0, input.iat);
    this.store.writeDoc(REVOCATIONS_DOC, this.file);
    return true;
  }

  /** Whether a logout covers a token with these details. */
  refuses(details: TokenDetails): boolean {
    if (details.sid && this.file.sids[details.sid] !== undefined) return true;
    for (const sub of details.subjects) {
      const until = this.file.subs[sub];
      // A token that does not say when it was issued is taken as issued before the logout.
      if (until !== undefined && (details.iat === null || details.iat <= until)) return true;
    }
    return false;
  }

  private static hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  /** The provider said this token is no longer active: it is refused until it would have expired. */
  markInactive(token: string, exp: number | null): void {
    const now = this.seconds();
    if (this.inactive.size > 50_000)
      for (const [k, until] of this.inactive) if (until < now) this.inactive.delete(k);
    this.inactive.set(Revocations.hash(token), exp ?? now + REVOCATION_KEEP_SECONDS);
  }

  /** Whether the provider called this very token inactive. */
  inactiveToken(token: string): boolean {
    return this.inactive.size > 0 && this.inactive.has(Revocations.hash(token));
  }
}

/** The day each person last showed a valid token, spread over small documents by their id. */
export class SeenLog {
  /** By document, then by person: one stamp rewrites one small document. */
  private readonly shards = new Map<string, Map<string, number>>();

  constructor(
    private readonly store: LiveStore,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  private static doc(userId: string): string {
    return `${SEEN_PREFIX}${createHash("sha256").update(userId).digest("hex").slice(0, 2)}`;
  }

  private load(): void {
    this.shards.clear();
    for (const name of this.store.listDocs()) {
      if (!name.startsWith(SEEN_PREFIX)) continue;
      const doc = this.store.readDoc(name);
      this.shards.set(name, new Map(Object.entries(numbers(isRecord(doc) ? doc.seen : null))));
    }
  }

  /** Read the days again when another process of a shared store wrote one of the documents. */
  reload(changed: readonly string[]): void {
    if (changed.some((n) => n.startsWith(SEEN_PREFIX))) this.load();
  }

  private today(): number {
    return Math.floor(this.now() / DAY_MS);
  }

  has(userId: string): boolean {
    return this.shards.get(SeenLog.doc(userId))?.has(userId) ?? false;
  }

  /** A valid token was shown today. Written once a day per person, not once a request. */
  stamp(userId: string): void {
    const today = this.today();
    const name = SeenLog.doc(userId);
    let shard = this.shards.get(name);
    if (shard?.get(userId) === today) return;
    if (!shard) {
      shard = new Map();
      this.shards.set(name, shard);
    }
    shard.set(userId, today);
    this.store.writeDoc(name, { seen: Object.fromEntries(shard) });
  }

  /** How many whole days ago the person last showed a valid token; null when never seen. */
  daysAbsent(userId: string): number | null {
    const day = this.shards.get(SeenLog.doc(userId))?.get(userId);
    return day === undefined ? null : this.today() - day;
  }

  /** The person is no longer tracked (what their groups gave was taken back). */
  forget(userId: string): void {
    const name = SeenLog.doc(userId);
    const shard = this.shards.get(name);
    if (shard?.delete(userId)) this.store.writeDoc(name, { seen: Object.fromEntries(shard) });
  }
}
