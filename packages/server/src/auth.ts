/**
 * Who is asking. Four modes, picked by configuration (docs/07_security_and_compliance.md,
 * "Identity"):
 *
 * - `dev` (Starter, the default): an optional shared token and a client-asserted user id that
 *   users.json may or may not know. Nothing is proven; first in owns a session.
 * - `oidc` (Team): the organisation's provider signs an ID token in the browser; the server
 *   verifies it against the provider's discovery document and JWKS (issuer, audience, expiry)
 *   and the user id is the token's subject (or email, when orgs.json says so). A user id a
 *   client asserts beside the token must match it. The token's groups claim becomes
 *   memberships through the `sso` mapping in orgs.json (packages/fleet/src/identity.ts).
 * - `supabase` (the hosted deployment, docs/20_hosting.md): Supabase Auth signs the person in
 *   with an emailed code or link and the web app sends the access token it was given. The
 *   server verifies it against the project's JWKS (`<url>/auth/v1/.well-known/jwks.json`;
 *   ES256 on current projects) or, for a project still signing with a shared secret, the
 *   HS256 secret. The user id is the token's `sub`, the name comes from `user_metadata`
 *   (`full_name`, `name`) or the email. A person users.json does not know is placed by the
 *   auto-join rules (orgs.ts) so a new sign-up lands in a working team.
 *
 * - `accounts` (docs/20_hosting.md, "Built-in accounts"): the server keeps people itself
 *   (accounts.ts): an email and a password give a session token, which is the bearer. The
 *   user id is the account's own opaque id; the email counts as proven only once a mailed
 *   code was entered, so without a mailer nobody's is.
 *
 * Verification is `jose`; the discovery document and the key set are fetched once and the
 * key set re-fetched on an unknown key id, as jose does on its own.
 */
import {
  createRemoteJWKSet,
  decodeProtectedHeader,
  type JWTPayload,
  errors as joseErrors,
  jwtVerify,
} from "jose";
import { type AutoJoinRule, parseAutoJoin } from "./orgs.js";
import {
  LOGOUT_EVENT,
  LOGOUT_MAX_AGE_SECONDS,
  LOGOUT_SKEW_SECONDS,
  type Revocations,
} from "./revocation.js";

export type AuthMode = "dev" | "oidc" | "supabase" | "accounts";

/** `accounts` mode: what the environment asks of the server's own accounts. */
export interface AccountsConfig {
  /** `HENOSIS_SIGNUP`: `closed` lets a new account be made only with an invitation link. */
  signup?: "open" | "closed" | undefined;
  /** `HENOSIS_AUTO_JOIN`: where a new person lands on a one-organisation server (orgs.ts). */
  autoJoin?: AutoJoinRule[] | undefined;
}

/** Who a session token names, and what the sign-in page needs to know (accounts.ts answers both). */
export interface AccountsVerifier {
  verify(token: string): Promise<Principal | null>;
  describe(): { signup: "open" | "closed"; mail: boolean };
}

export interface OidcConfig {
  /** `HENOSIS_OIDC_ISSUER`: the provider's issuer URL; `/.well-known/openid-configuration` hangs off it. */
  issuer: string;
  /** `HENOSIS_OIDC_CLIENT_ID`: the public client the web app signs in as. */
  clientId: string;
  /** `HENOSIS_OIDC_AUDIENCE`: what the token's `aud` must carry when it is not the client id. */
  audience?: string | undefined;
  /** Which claim names the person; `sub` unless orgs.json `sso.userIdClaim` says `email`. */
  userIdClaim?: "sub" | "email" | undefined;
  /** The claim carrying the directory groups; `groups` unless orgs.json says otherwise. */
  groupsClaim?: string | undefined;
  /** What the web app asks for; `openid profile email` unless told otherwise. */
  scopes?: readonly string[] | undefined;
  /** The provider's name on the sign-in button; the issuer's host when absent. */
  name?: string | undefined;
  /**
   * `HENOSIS_OIDC_CLIENT_SECRET`: with it, and when the provider's discovery names an
   * introspection endpoint (RFC 7662), an open socket's token is also asked about there, so a
   * sign-in the provider ended is noticed before the token expires. Never sent to a browser.
   */
  clientSecret?: string | undefined;
  /** `HENOSIS_OIDC_INTROSPECT_SECONDS`: how long one answer about a token is believed (60 by default, 10 at least). */
  introspectSeconds?: number | undefined;
  /**
   * `HENOSIS_OIDC_ABSENT_DAYS`: days without a valid token after which what a person's
   * directory groups gave them is taken back until they sign in again (7 by default; 0 never).
   */
  absentDays?: number | undefined;
}

export interface SupabaseConfig {
  /** `SUPABASE_URL`: the project URL, e.g. https://eeriyaokbknxduztnawr.supabase.co. */
  url: string;
  /** `SUPABASE_ANON_KEY`: the public key the web app creates its client with. */
  anonKey: string;
  /** Where the signing keys are; `<url>/auth/v1/.well-known/jwks.json` by default. */
  jwksUri?: string | undefined;
  /** What the token's `iss` must be; `<url>/auth/v1` by default. */
  issuer?: string | undefined;
  /** What the token's `aud` must carry; `authenticated` by default. */
  audience?: string | undefined;
  /** `SUPABASE_JWT_SECRET`: for a project whose Auth still signs HS256 tokens with a shared secret. */
  jwtSecret?: string | undefined;
  /** `HENOSIS_AUTO_JOIN`: where a verified person users.json does not know is placed (orgs.ts). */
  autoJoin?: AutoJoinRule[] | undefined;
}

export type AuthConfig =
  | { mode: "dev"; token?: string | undefined }
  | ({ mode: "oidc" } & OidcConfig)
  | ({ mode: "supabase" } & SupabaseConfig)
  | ({ mode: "accounts" } & AccountsConfig);

/** The person behind a request, as far as the server can tell. */
export interface Principal {
  userId: string;
  name: string | null;
  email: string | null;
  /** The directory groups the token carried; empty in dev mode. */
  groups: string[];
  /** True when a verified ID token named this person; false for a dev-mode assertion. */
  verified: boolean;
}

/** The part of the directory mapping (`sso` in orgs.json) that says how a token is read. */
export interface SsoClaims {
  userIdClaim?: "sub" | "email" | undefined;
  groupsClaim?: string | undefined;
}

/** What else an oidc token proved, beside who the person is (`Auth.detailsOf`). */
export interface TokenDetails {
  /**
   * The stable ids the token carried for this person (`sub`, and `oid` where the provider
   * sends one), so a directory that knows them by one of those can match them (scim.ts).
   */
  subjects: string[];
  /** The provider's session the token belongs to (`sid`), for a back-channel logout. */
  sid: string | null;
  /** When the token was issued and when it ends, in seconds since 1970. */
  iat: number | null;
  exp: number | null;
}

/** What `GET /api/auth` tells a client, so it knows how to sign in. */
export interface AuthDescription {
  mode: AuthMode;
  /** dev: whether the server wants the shared token. */
  tokenRequired?: boolean;
  /** oidc: the provider as the web app needs it for the authorization code flow with PKCE. */
  provider?: string;
  issuer?: string;
  clientId?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  endSessionEndpoint?: string | null;
  scopes?: string[];
  /** oidc: the claim that names the person when it is not `sub`, so the web app reads the same one. */
  userIdClaim?: "sub" | "email";
  /** oidc: why the provider's endpoints are missing (discovery failed); the client shows it. */
  error?: string;
  /** supabase: the project the web app creates its client against. */
  url?: string;
  anonKey?: string;
  /** accounts: whether anyone may make an account, and whether codes are mailed here. */
  signup?: "open" | "closed";
  mail?: boolean;
}

/** A refusal: the message is what the client sees, always starting with `unauthorized`. */
export class AuthError extends Error {
  readonly status = 401;
  constructor(reason?: string) {
    super(reason ? `unauthorized: ${reason}` : "unauthorized");
    this.name = "AuthError";
  }
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
  introspection_endpoint?: string;
}

/** What a logout token said, once it was verified (OpenID Connect Back-Channel Logout 1.0). */
export interface LogoutClaims {
  sub: string | null;
  sid: string | null;
  iat: number;
  jti: string;
}

/** How long one introspection answer about a token is believed, unless the operator says. */
export const INTROSPECT_SECONDS = 60;

const DEFAULT_SCOPES = ["openid", "profile", "email"];
const SUPABASE_AUDIENCE = "authenticated";

/**
 * The mode the environment asks for: `HENOSIS_AUTH=supabase` turns Supabase Auth on (then
 * `SUPABASE_URL` and `SUPABASE_ANON_KEY` are required, `SUPABASE_JWT_SECRET` and
 * `HENOSIS_AUTO_JOIN` optional); else `HENOSIS_OIDC_ISSUER` turns oidc on (and then
 * `HENOSIS_OIDC_CLIENT_ID` is required, `HENOSIS_OIDC_AUDIENCE` optional); otherwise dev with
 * the shared token given (`--token` or `HENOSIS_TOKEN`). `HENOSIS_AUTH=accounts` turns the
 * server's own accounts on (`HENOSIS_SIGNUP=closed` and `HENOSIS_AUTO_JOIN` optional).
 */
export function authConfigFromEnv(
  env: Record<string, string | undefined>,
  devToken?: string | undefined,
): AuthConfig {
  const asked = env.HENOSIS_AUTH?.trim().toLowerCase();
  if (asked === "supabase") {
    const url = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
    const anonKey = env.SUPABASE_ANON_KEY?.trim();
    if (!url || !anonKey)
      throw new Error("HENOSIS_AUTH=supabase needs SUPABASE_URL and SUPABASE_ANON_KEY");
    const jwtSecret = env.SUPABASE_JWT_SECRET?.trim();
    return {
      mode: "supabase",
      url,
      anonKey,
      ...(jwtSecret ? { jwtSecret } : {}),
      autoJoin: parseAutoJoin(env.HENOSIS_AUTO_JOIN),
    };
  }
  if (asked === "accounts") {
    const signup = env.HENOSIS_SIGNUP?.trim().toLowerCase();
    if (signup && signup !== "open" && signup !== "closed")
      throw new Error(`HENOSIS_SIGNUP=${signup} is not a setting; use open or closed`);
    return {
      mode: "accounts",
      signup: signup === "closed" ? "closed" : "open",
      autoJoin: parseAutoJoin(env.HENOSIS_AUTO_JOIN),
    };
  }
  if (asked && asked !== "dev" && asked !== "oidc")
    throw new Error(`HENOSIS_AUTH=${asked} is not a mode; use dev, oidc, supabase or accounts`);
  const issuer = asked === "dev" ? undefined : env.HENOSIS_OIDC_ISSUER?.trim();
  if (!issuer) return { mode: "dev", token: devToken };
  const clientId = env.HENOSIS_OIDC_CLIENT_ID?.trim();
  if (!clientId) throw new Error("HENOSIS_OIDC_ISSUER is set but HENOSIS_OIDC_CLIENT_ID is not");
  const audience = env.HENOSIS_OIDC_AUDIENCE?.trim();
  const clientSecret = env.HENOSIS_OIDC_CLIENT_SECRET?.trim();
  const whole = (name: string, min: number, max: number): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new Error(`${name}=${raw} is not a whole number from ${min} to ${max}`);
    return n;
  };
  const introspectSeconds = whole("HENOSIS_OIDC_INTROSPECT_SECONDS", 10, 3600);
  const absentDays = whole("HENOSIS_OIDC_ABSENT_DAYS", 0, 3650);
  return {
    mode: "oidc",
    issuer,
    clientId,
    ...(audience ? { audience } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(introspectSeconds !== undefined ? { introspectSeconds } : {}),
    ...(absentDays !== undefined ? { absentDays } : {}),
  };
}

/** The supabase settings with every default filled in. */
interface SupabaseResolved {
  url: string;
  anonKey: string;
  jwksUri: string;
  issuer: string;
  audience: string;
  jwtSecret: string | null;
}

export class Auth {
  readonly mode: AuthMode;
  /** dev: the shared token, when the server wants one. */
  readonly sharedToken: string | null;
  private readonly oidc: OidcConfig | null;
  private readonly supabase: SupabaseResolved | null;
  private discovery: Promise<Discovery> | null = null;
  private jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  /** accounts: the registry that knows the sessions; the server hands it over (`useAccounts`). */
  private accounts: AccountsVerifier | null = null;
  /** oidc: the rest of what a token proved, by the person `verify` answered. */
  private readonly details = new WeakMap<Principal, TokenDetails>();
  /** oidc: the logouts and inactive tokens the provider told of; the server hands it over. */
  private revocations: Revocations | null = null;
  /** oidc: what introspection last said of a token, by the token, with when it was asked. */
  private readonly asked = new Map<string, { at: number; active: boolean }>();
  private introspectFailedAt = 0;
  /** A line for the operator's log; never a token. */
  log: ((line: string) => void) | null = null;
  /** oidc: the directory mapping as it stands now (`sso` in orgs.json); the server hands it over. */
  private mapping: (() => SsoClaims | null) | null = null;

  constructor(cfg: AuthConfig = { mode: "dev" }) {
    this.mode = cfg.mode;
    this.oidc = null;
    this.supabase = null;
    if (cfg.mode === "dev") {
      this.sharedToken = cfg.token || null;
    } else if (cfg.mode === "oidc") {
      this.sharedToken = null;
      const { mode: _mode, ...rest } = cfg;
      this.oidc = { ...rest, issuer: rest.issuer.replace(/\/+$/, "") };
    } else if (cfg.mode === "accounts") {
      this.sharedToken = null;
    } else {
      this.sharedToken = null;
      const url = cfg.url.replace(/\/+$/, "");
      this.supabase = {
        url,
        anonKey: cfg.anonKey,
        jwksUri: cfg.jwksUri ?? `${url}/auth/v1/.well-known/jwks.json`,
        issuer: (cfg.issuer ?? `${url}/auth/v1`).replace(/\/+$/, ""),
        audience: cfg.audience ?? SUPABASE_AUDIENCE,
        jwtSecret: cfg.jwtSecret || null,
      };
    }
  }

  /** oidc: tokens a provider's logout or its introspection covers are refused from here on. */
  useRevocations(revocations: Revocations): void {
    this.revocations = revocations;
  }

  /**
   * oidc: the directory mapping names the claim that names a person and the claim that
   * carries the groups. It is read on every token, so a change to the mapping holds from the
   * next sign-in without a restart. What it leaves out falls to the config.
   */
  useMapping(source: () => SsoClaims | null): void {
    this.mapping = source;
  }

  /** oidc: the claim that names the person: the mapping's, else the config's, else `sub`. */
  get userIdClaim(): "sub" | "email" {
    return this.mapping?.()?.userIdClaim ?? this.oidc?.userIdClaim ?? "sub";
  }

  /** oidc: the claim that carries the directory groups: the mapping's, else the config's, else `groups`. */
  get groupsClaim(): string {
    return this.mapping?.()?.groupsClaim || this.oidc?.groupsClaim || "groups";
  }

  /** oidc: after how many days without a valid token a person's directory groups lapse; null outside oidc. */
  get absentDays(): number | null {
    return this.oidc ? (this.oidc.absentDays ?? null) : null;
  }

  /** accounts: the server's registry of accounts and sessions answers for a token from here on. */
  useAccounts(accounts: AccountsVerifier): void {
    this.accounts = accounts;
  }

  /** The provider's name for the sign-in button. */
  get providerName(): string | null {
    if (this.mode === "accounts") return "your email and password";
    if (this.supabase) return "your email";
    if (!this.oidc) return null;
    if (this.oidc.name) return this.oidc.name;
    try {
      return new URL(this.oidc.issuer).host;
    } catch {
      return this.oidc.issuer;
    }
  }

  /**
   * dev: whether a write carrying this token may go ahead (no shared token, or the right one).
   * oidc, supabase: always true here; the token was checked by `authenticate` first.
   */
  acceptsSharedToken(token: string | null | undefined): boolean {
    if (this.mode !== "dev" || !this.sharedToken) return true;
    return token === this.sharedToken;
  }

  /**
   * What the client needs to sign in. In oidc mode this reads the discovery document once;
   * when the provider cannot be reached the mode is still oidc (the client must not fall
   * back to the dev form), with `error` saying why and no endpoints. In supabase mode the
   * project URL and the public key, which is all the web app's client needs.
   */
  async describe(): Promise<AuthDescription> {
    if (this.mode === "accounts")
      return {
        mode: "accounts",
        ...(this.accounts?.describe() ?? { signup: "closed", mail: false }),
      };
    if (this.supabase)
      return { mode: "supabase", url: this.supabase.url, anonKey: this.supabase.anonKey };
    if (!this.oidc) return { mode: "dev", tokenRequired: Boolean(this.sharedToken) };
    const base: AuthDescription = {
      mode: "oidc",
      provider: this.providerName ?? this.oidc.issuer,
      issuer: this.oidc.issuer,
      clientId: this.oidc.clientId,
      scopes: [...(this.oidc.scopes ?? DEFAULT_SCOPES)],
      ...(this.userIdClaim !== "sub" ? { userIdClaim: this.userIdClaim } : {}),
    };
    try {
      const doc = await this.discover();
      return {
        ...base,
        authorizationEndpoint: doc.authorization_endpoint,
        tokenEndpoint: doc.token_endpoint,
        endSessionEndpoint: doc.end_session_endpoint ?? null,
      };
    } catch (err) {
      return { ...base, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Resolve a request to a person, or to nobody (null) when nothing identifies it.
   *
   * dev: `enforceShared` makes a wrong or missing shared token a refusal (a `join` does this;
   * reads do not); the asserted user id is taken at its word.
   * oidc, supabase: a token is verified and names the person; an asserted user id that
   * differs from it is refused, and an asserted user id without a token is refused too. No
   * token and no assertion is nobody.
   */
  async authenticate(input: {
    token?: string | null | undefined;
    userId?: string | null | undefined;
    name?: string | null | undefined;
    enforceShared?: boolean;
  }): Promise<Principal | null> {
    const token = input.token || null;
    const asserted = input.userId || null;
    if (this.mode === "dev") {
      if (input.enforceShared && this.sharedToken && token !== this.sharedToken)
        throw new AuthError();
      if (!asserted) return null;
      return {
        userId: asserted,
        name: input.name ?? null,
        email: null,
        groups: [],
        verified: false,
      };
    }
    if (!token) {
      if (asserted) throw new AuthError(`sign in with ${this.providerName}`);
      return null;
    }
    const who = await this.verify(token);
    if (asserted && asserted !== who.userId)
      throw new AuthError("the user id does not match the token");
    return who;
  }

  /** Verify an ID token (oidc) or an access token (supabase) and read the person out of it. */
  async verify(token: string): Promise<Principal> {
    if (this.mode === "accounts") {
      // A session token: unknown, revoked and expired are one answer.
      const who = await this.accounts?.verify(token);
      if (!who) throw new AuthError("sign in again");
      return who;
    }
    if (this.supabase) return this.verifySupabase(token, this.supabase);
    const cfg = this.oidc;
    if (!cfg) throw new AuthError("the server runs in dev mode");
    const doc = await this.discover();
    const jwks = this.jwks;
    if (!jwks) throw new AuthError("the provider's keys are not available");
    let payload: JWTPayload;
    try {
      const issuers = [cfg.issuer, doc.issuer].filter((v, i, a) => v && a.indexOf(v) === i);
      ({ payload } = await jwtVerify(token, jwks, {
        issuer: issuers,
        audience: cfg.audience ?? cfg.clientId,
      }));
    } catch (err) {
      throw new AuthError(describeJoseError(err));
    }
    const claim = this.userIdClaim;
    const userId = stringClaim(payload, claim);
    if (!userId) throw new AuthError(`the token has no ${claim} claim`);
    // The address is used only when the provider says the person proved it (`email_verified`).
    const email = isTrue(payload.email_verified) ? stringClaim(payload, "email") : null;
    const name =
      stringClaim(payload, "name") ?? stringClaim(payload, "preferred_username") ?? email;
    const who: Principal = {
      userId,
      name,
      email,
      groups: groupsOf(payload[this.groupsClaim]),
      verified: true,
    };
    const subjects = [stringClaim(payload, "sub"), stringClaim(payload, "oid")].filter(
      (v): v is string => v !== null,
    );
    const details: TokenDetails = {
      subjects: [...new Set(subjects)],
      sid: stringClaim(payload, "sid"),
      iat: typeof payload.iat === "number" ? payload.iat : null,
      exp: typeof payload.exp === "number" ? payload.exp : null,
    };
    // The provider ended this sign-in before the token's own end (revocation.ts).
    if (this.revocations?.refuses(details) || this.revocations?.inactiveToken(token))
      throw new AuthError(`your sign-in was ended by ${this.providerName}; sign in again`);
    this.details.set(who, details);
    return who;
  }

  /**
   * Verify an open socket's token again. Beyond `verify`, where the provider has an
   * introspection endpoint and the operator gave a client secret, the provider itself is
   * asked whether the token is still active (RFC 7662); an answer is believed for a minute,
   * so several sockets of one sign-in ask once. A provider that cannot be reached, or that
   * refuses the question, ends nothing.
   */
  async checkAgain(token: string): Promise<Principal> {
    const who = await this.verify(token);
    const cfg = this.oidc;
    if (!cfg?.clientSecret || !this.revocations) return who;
    const doc = await this.discover();
    if (!doc.introspection_endpoint) return who;
    const now = Date.now();
    const ttl = (cfg.introspectSeconds ?? INTROSPECT_SECONDS) * 1000;
    let known = this.asked.get(token);
    if (!known || now - known.at >= ttl) {
      const active = await this.introspect(doc.introspection_endpoint, token, cfg);
      if (active === null) return who;
      if (this.asked.size > 50_000)
        for (const [k, v] of this.asked) if (now - v.at >= ttl) this.asked.delete(k);
      known = { at: now, active };
      this.asked.set(token, known);
    }
    if (!known.active) {
      this.asked.delete(token);
      this.revocations.markInactive(token, this.details.get(who)?.exp ?? null);
      throw new AuthError(`your sign-in was ended by ${this.providerName}; sign in again`);
    }
    return who;
  }

  /** Ask the provider about one token; null when it gave no usable answer. */
  private async introspect(
    endpoint: string,
    token: string,
    cfg: OidcConfig,
  ): Promise<boolean | null> {
    const basic = Buffer.from(
      `${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret ?? "")}`,
    ).toString("base64");
    const failed = (why: string): null => {
      // Said once a minute at most: a provider that is down is asked about every socket.
      if (Date.now() - this.introspectFailedAt > 60_000) {
        this.introspectFailedAt = Date.now();
        this.log?.(`auth: token introspection gave no answer (${why}); sockets are kept`);
      }
      return null;
    };
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Basic ${basic}`,
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({ token }).toString(),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return failed(`status ${res.status}`);
      const body = (await res.json()) as { active?: unknown };
      return typeof body.active === "boolean" ? body.active : failed("no active field");
    } catch (err) {
      return failed(err instanceof Error ? err.name : "error");
    }
  }

  /**
   * Verify a logout token the provider posted (back-channel logout): signed by the provider's
   * key, from the issuer, for this client, recent, carrying the logout event and no nonce,
   * and naming a person, a session, or both. A refusal's message says which of these failed.
   */
  async verifyLogoutToken(token: string): Promise<LogoutClaims> {
    const cfg = this.oidc;
    if (!cfg) throw new AuthError("this server does not sign people in through a provider");
    const doc = await this.discover();
    const jwks = this.jwks;
    if (!jwks) throw new AuthError("the provider's keys are not available");
    let payload: JWTPayload;
    try {
      const issuers = [cfg.issuer, doc.issuer].filter((v, i, a) => v && a.indexOf(v) === i);
      ({ payload } = await jwtVerify(token, jwks, {
        issuer: issuers,
        audience: cfg.audience ?? cfg.clientId,
      }));
    } catch (err) {
      throw new AuthError(describeJoseError(err));
    }
    const events = payload.events;
    if (!events || typeof events !== "object" || !(LOGOUT_EVENT in (events as object)))
      throw new AuthError("the token is not a logout token: it carries no logout event");
    if (payload.nonce !== undefined)
      throw new AuthError("the token is not a logout token: it carries a nonce");
    const sub = stringClaim(payload, "sub");
    const sid = stringClaim(payload, "sid");
    if (!sub && !sid) throw new AuthError("the logout token names neither a person nor a session");
    const jti = stringClaim(payload, "jti");
    if (!jti) throw new AuthError("the logout token has no jti");
    const now = Math.floor(Date.now() / 1000);
    const iat = typeof payload.iat === "number" ? payload.iat : null;
    if (iat === null || iat < now - LOGOUT_MAX_AGE_SECONDS || iat > now + LOGOUT_SKEW_SECONDS)
      throw new AuthError("the logout token is too old, or has no time of issue");
    return { sub, sid, iat, jti };
  }

  /** What else the token behind a verified person proved; null outside oidc. */
  detailsOf(who: Principal | null | undefined): TokenDetails | null {
    return who ? (this.details.get(who) ?? null) : null;
  }

  /**
   * A Supabase access token: signed by the project's current key (the JWKS; ES256 today) or,
   * when the token says HS256 and a secret was given, by that shared secret. Issuer and
   * audience are the project's Auth and `authenticated`.
   */
  private async verifySupabase(token: string, cfg: SupabaseResolved): Promise<Principal> {
    let payload: JWTPayload;
    try {
      const header = decodeProtectedHeader(token);
      if (!this.jwks) this.jwks = createRemoteJWKSet(new URL(cfg.jwksUri));
      const key =
        header.alg === "HS256" && cfg.jwtSecret
          ? new TextEncoder().encode(cfg.jwtSecret)
          : this.jwks;
      ({ payload } = await jwtVerify(token, key, {
        issuer: cfg.issuer,
        audience: cfg.audience,
      }));
    } catch (err) {
      throw new AuthError(describeJoseError(err));
    }
    const userId = stringClaim(payload, "sub");
    if (!userId) throw new AuthError("the token has no sub claim");
    // An anonymous sign-in is nobody in particular: it makes no workspace and joins none.
    if (payload.is_anonymous === true) throw new AuthError("sign in with your email");
    const meta = objectClaim(payload, "user_metadata");
    const app = objectClaim(payload, "app_metadata");
    // The address is the person's only when the token shows they proved it: Supabase marks it
    // confirmed, or the session itself began with a code or a link sent to it. An address
    // nobody confirmed names nobody (an invitation "for this address alone" rests on this).
    const email = supabaseEmailProven(payload, meta, app) ? stringClaim(payload, "email") : null;
    const name =
      stringClaim(meta, "full_name") ??
      stringClaim(meta, "name") ??
      stringClaim(meta, "user_name") ??
      email;
    return { userId, name, email, groups: groupsOf(app.groups), verified: true };
  }

  /** The provider's discovery document, fetched once; a failure is retried on the next call. */
  private discover(): Promise<Discovery> {
    const cfg = this.oidc;
    if (!cfg) return Promise.reject(new AuthError("the server runs in dev mode"));
    if (!this.discovery) {
      const url = `${cfg.issuer}/.well-known/openid-configuration`;
      this.discovery = (async () => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`discovery ${url} answered ${res.status}`);
        const doc = (await res.json()) as Partial<Discovery>;
        if (!doc.jwks_uri || !doc.authorization_endpoint || !doc.token_endpoint)
          throw new Error(
            `discovery ${url} lacks jwks_uri, authorization_endpoint or token_endpoint`,
          );
        this.jwks = createRemoteJWKSet(new URL(doc.jwks_uri));
        return { ...doc, issuer: doc.issuer ?? cfg.issuer } as Discovery;
      })().catch((err: unknown) => {
        this.discovery = null;
        throw err;
      });
    }
    return this.discovery;
  }
}

function stringClaim(payload: Record<string, unknown>, name: string): string | null {
  const v = payload[name];
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** A claim that says yes: `true`, or the string some providers send for it. */
function isTrue(v: unknown): boolean {
  return v === true || v === "true";
}

/**
 * Whether a Supabase access token shows its address was proved: `email_verified` in the user
 * or app metadata, a confirmation time, or a session that began with a code or a link sent to
 * the address (`amr`: `otp`, `magiclink`, `email/signup`, `invite`, `recovery`).
 */
function supabaseEmailProven(
  payload: JWTPayload,
  meta: Record<string, unknown>,
  app: Record<string, unknown>,
): boolean {
  if (isTrue(meta.email_verified) || isTrue(app.email_verified)) return true;
  if (typeof payload.email_confirmed_at === "string" && payload.email_confirmed_at) return true;
  const amr = Array.isArray(payload.amr) ? payload.amr : [];
  return amr.some((m: unknown) => {
    const method =
      typeof m === "string"
        ? m
        : m && typeof m === "object"
          ? (m as { method?: unknown }).method
          : null;
    return (
      typeof method === "string" &&
      ["otp", "magiclink", "email/signup", "invite", "recovery"].includes(method)
    );
  });
}

/** A nested object claim (`user_metadata`, `app_metadata`), or an empty one. */
function objectClaim(payload: JWTPayload, name: string): Record<string, unknown> {
  const v = payload[name];
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Groups arrive as an array of strings, or as one space-separated string from some providers. */
function groupsOf(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((g): g is string => typeof g === "string");
  if (typeof v === "string") return v.split(/\s+/).filter(Boolean);
  return [];
}

function describeJoseError(err: unknown): string {
  if (err instanceof joseErrors.JWTExpired) return "the token has expired";
  if (err instanceof joseErrors.JWTClaimValidationFailed) {
    if (err.claim === "aud") return "the token is for another audience";
    if (err.claim === "iss") return "the token is from another issuer";
    return `the token's ${err.claim} claim is not acceptable`;
  }
  if (err instanceof joseErrors.JWSSignatureVerificationFailed)
    return "the token's signature does not verify";
  if (err instanceof joseErrors.JWKSNoMatchingKey) return "the token is signed by an unknown key";
  if (err instanceof joseErrors.JOSEError) return `invalid token (${err.code})`;
  return err instanceof Error ? err.message : String(err);
}
