/**
 * Built-in accounts over HTTP (accounts.ts; docs/20_hosting.md, "Built-in accounts"). Only on
 * a server whose identity mode is `accounts`.
 *
 * Reached without a session, because they are how one begins:
 *
 *   POST /api/account/signup        { name, email, password, invite? }   make an account, signed in
 *   POST /api/account/signin        { email, password }                   a session token, once
 *   POST /api/account/reset/request { email }                             mail a reset code (a mailer)
 *   POST /api/account/reset         { email, code, password } | { token, password }
 *
 * Everything else needs the session's token in `authorization: Bearer` (never in the address,
 * where it would be written into logs):
 *
 *   GET  /api/account                          the account: id, name, email, whether it is proven
 *   PUT  /api/account            { name }      the name the person goes by
 *   POST /api/account/password   { current, next }   change it; every other session ends
 *   POST /api/account/signout { deviceId? }    end this session; with the id the browser was
 *                                              given when it turned notifications on, that
 *                                              device's push subscription ends with it
 *   POST /api/account/signout-all              end every session, this one included, and
 *                                              every push subscription of the person
 *   POST /api/account/verify     { code }      enter the mailed code: the email is proven
 *   POST /api/account/verify/resend            mail the code again
 *
 * An account route answers about one account, the caller's own, and about no workspace: a
 * person in no workspace learns nothing here of any. When sessions end (a sign-out, a
 * changed or reset password) the person's open sockets are closed; a browser whose session
 * is still good connects again by itself. Bodies are read through the bounded
 * reader; every answer says `cache-control: no-store`.
 *
 * The client address the limits count by is the socket's own, unless the server was told how
 * many proxies stand in front of it (`trustProxy`): then it is the entry that many from the
 * right of `x-forwarded-for`, the one the outermost proxy we trust wrote. Anything further
 * left is what the client claimed and is never read, so a made-up header moves no limit.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { AccountError, type Accounts, cleanEmail } from "./accounts.js";
import { RequestError, readJson } from "./http.js";
import type { OrgRegistry } from "./orgs.js";

export const ACCOUNT_PATH =
  /^\/api\/account(?:\/(signup|signin|signout|signout-all|password|verify|verify\/resend|reset|reset\/request))?$/;

/** The largest body an account route reads: a name, an email, two passwords. */
const ACCOUNT_BODY_BYTES = 8 * 1024;

export interface AccountsApiContext {
  accounts: Accounts;
  orgs: OrgRegistry;
  /** How many proxies in front of this server write `x-forwarded-for`; 0 trusts none. */
  trustProxy: number;
  /** Whether this process may answer (it holds a shared store's lease). */
  serving: () => Promise<boolean>;
  /** Read the shared documents again, right before a change is decided and written. */
  fresh: () => Promise<void>;
  /**
   * Called when sessions of an account ended (a sign-out, a changed or reset password), so
   * the sockets that were opened with them do not go on listening.
   */
  onSessionsEnded?: ((userId: string) => void) | undefined;
  /**
   * A sign-out ends the push subscription of the device it happened on (reach.ts); with null,
   * of every device of the person. A device id that is not the person's does nothing.
   */
  endDevices?: ((userId: string, deviceId: string | null) => void) | undefined;
  log?: ((line: string) => void) | undefined;
}

/** `HENOSIS_TRUST_PROXY`: how many proxies in front of the server write `x-forwarded-for`. */
export function trustProxyFromEnv(env: Record<string, string | undefined>, fallback = 0): number {
  const asked = env.HENOSIS_TRUST_PROXY?.trim();
  if (!asked) return fallback;
  const hops = Number(asked);
  if (!Number.isInteger(hops) || hops < 0 || hops > 8)
    throw new Error(`HENOSIS_TRUST_PROXY=${asked} is not a count of proxies; use 0, 1, 2...`);
  return hops;
}

/** The address a request came from, as far as this server can know it (see the module comment). */
export function clientAddress(req: IncomingMessage, trustProxy: number): string {
  const direct = req.socket.remoteAddress ?? "";
  if (trustProxy <= 0) return direct;
  const header = req.headers["x-forwarded-for"];
  const chain = (Array.isArray(header) ? header.join(",") : (header ?? ""))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return chain[chain.length - trustProxy] ?? chain[0] ?? direct;
}

function bearer(req: IncomingMessage): string {
  const h = req.headers.authorization;
  return typeof h === "string" && h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
}

/** Handle `/api/account…`; false when the URL is something else. */
export function handleAccountsApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AccountsApiContext,
  json: (code: number, body: unknown) => boolean,
): boolean {
  const m = url.pathname.match(ACCOUNT_PATH);
  if (!m) return false;
  const part = m[1] ?? "";
  const method = req.method ?? "GET";
  const { accounts } = ctx;
  res.setHeader("cache-control", "no-store");
  const fail = (err: unknown): boolean => {
    if (err instanceof AccountError) {
      if (err.retryAfter) res.setHeader("retry-after", String(err.retryAfter));
      return json(err.status, {
        error: err.message,
        ...(err.field ? { field: err.field } : {}),
        ...(err.retryAfter ? { retryAfter: err.retryAfter } : {}),
      });
    }
    if (err instanceof RequestError) return json(err.status, { error: err.message });
    ctx.log?.(`accounts: ${err instanceof Error ? err.message : String(err)}`);
    return json(500, { error: "Something went wrong. Try again." });
  };
  const address = clientAddress(req, ctx.trustProxy);
  const body = () => readJson(req, ACCOUNT_BODY_BYTES);

  const work = async (): Promise<boolean> => {
    if (!(await ctx.serving())) {
      res.setHeader("retry-after", "2");
      return json(503, { error: "The server is starting. Try again in a moment." });
    }
    if (part === "signup" || part === "signin" || part === "reset" || part === "reset/request") {
      if (method !== "POST") return json(405, { error: "POST" });
      const b = await body();
      await ctx.fresh();
      if (part === "signin") return json(200, await accounts.signIn(b, address));
      if (part === "reset/request") {
        accounts.requestReset(b.email, address);
        return json(200, { ok: true });
      }
      if (part === "reset") {
        ctx.onSessionsEnded?.(
          typeof b.token === "string"
            ? await accounts.resetWithToken({ token: b.token, password: b.password }, address)
            : await accounts.resetWithCode(b, address),
        );
        return json(200, { ok: true });
      }
      if (accounts.signup === "closed") {
        // Closed to strangers: an open invitation link (for this address, when it names one)
        // lets its holder make the one account they then accept it with.
        const found = typeof b.invite === "string" ? ctx.orgs.inviteByToken(b.invite) : null;
        const forThem = !found?.invite.email || found.invite.email === cleanEmail(b.email);
        if (found?.invite.state !== "open" || !forThem)
          throw new AccountError(
            403,
            "This server is not taking new accounts. Ask for an invitation link.",
          );
      }
      return json(201, await accounts.signUp(b, address, ctx.fresh));
    }

    // Everything below is the caller's own account, named by the session token alone.
    const token = bearer(req);
    let found = accounts.sessionOfToken(token);
    if (!found && token) {
      // Another instance may have signed this person in a moment ago.
      await ctx.fresh();
      found = accounts.sessionOfToken(token);
    }
    if (!found) return json(401, { error: "unauthorized: sign in again" });
    const id = found.account.id;
    const view = () => json(200, { account: accounts.view(id), mail: accounts.mail });

    if (!part) {
      if (method === "GET") return view();
      if (method !== "PUT") return json(405, { error: "GET or PUT" });
      const b = await body();
      await ctx.fresh();
      const next = accounts.rename(id, b.name);
      ctx.orgs.renamePerson(id, next.name);
      return view();
    }
    if (method !== "POST") return json(405, { error: "POST" });
    if (part === "signout") {
      // The body is optional: an older page sends none.
      const b = await body().catch(() => ({}) as Record<string, unknown>);
      accounts.signOut(token);
      if (typeof b.deviceId === "string" && b.deviceId.length <= 64)
        ctx.endDevices?.(id, b.deviceId);
      ctx.onSessionsEnded?.(id);
      return json(200, { ok: true });
    }
    if (part === "signout-all") {
      await ctx.fresh();
      const ended = accounts.signOutEverywhere(id);
      ctx.endDevices?.(id, null);
      ctx.onSessionsEnded?.(id);
      return json(200, { ok: true, ended });
    }
    if (part === "password") {
      const b = await body();
      await ctx.fresh();
      const done = await accounts.changePassword(token, b, address);
      ctx.onSessionsEnded?.(id);
      ctx.log?.(`accounts: ${id} changed their password`);
      return json(200, { ok: true, ended: done.ended });
    }
    if (part === "verify/resend") {
      await ctx.fresh();
      accounts.resendCode(id);
      return json(200, { ok: true });
    }
    // part === "verify"
    const b = await body();
    await ctx.fresh();
    accounts.confirmEmail(id, b.code);
    return view();
  };
  void work().catch(fail);
  return true;
}
