/**
 * A lifetime for what waits on people (docs/26_governance.md, "A lifetime for what waits").
 * An approval nobody votes on and a plan nobody rates used to wait for ever. A workspace can
 * give them a lifetime: off unless an admin turns it on, 72 hours when it is on and no
 * number was given. When it passes, the session's log gets an event that says the request
 * expired (`approval.expired`, `plan.expired`), the request is over and not approved, the
 * agent is told so in a sentence (and that asking again starts a new request), and the
 * people it still waited on are told once (notify.ts).
 *
 * A log's clock is logical, so when a request began is kept here, on the wall clock, in a
 * document per workspace (`lifetime.<workspace>`) with the setting. A request the server
 * first sees already waiting (the setting was just turned on, or the request is older than
 * this build) is counted from that look, never from a guess.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Session } from "@henosis/kernel";
import type { SessionEvent } from "@henosis/protocol";
import type { Auth, Principal } from "./auth.js";
import { bearerOf, readJson } from "./http.js";
import type { OrgRegistry } from "./orgs.js";
import type { LiveStore } from "./store/index.js";

export const LIFETIME_DOC_PREFIX = "lifetime.";
/** The lifetime a workspace gets when it turns the setting on and names no number. */
export const DEFAULT_LIFETIME_HOURS = 72;
/** The shortest and the longest a workspace can set: an hour, a year. */
export const MIN_LIFETIME_HOURS = 1;
export const MAX_LIFETIME_HOURS = 24 * 365;
/** How often the open sessions are looked through, however often the sweep is called. */
const LOOK_EVERY_MS = 30_000;
const HOUR_MS = 3_600_000;

export interface LifetimePolicy {
  /** Hours a request waits before it expires; null when nothing expires. */
  hours: number | null;
}

interface OrgLifetime {
  hours: number | null;
  /** When each waiting request was first seen, by `<session>|<branch>|a or p|<id>`. */
  since: Record<string, number>;
}

export class LifetimeError extends Error {
  constructor(
    readonly status: 400 | 403 | 404,
    message: string,
  ) {
    super(message);
    this.name = "LifetimeError";
  }
}

export interface LifetimeDeps {
  store: LiveStore;
  orgs: OrgRegistry;
  /** The sessions open on this server, by project: a request that waits keeps its session open. */
  projects: ReadonlyMap<string, { hosts: Iterable<[string, { session: Session }]> }>;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
}

const docOf = (orgId: string): string =>
  `${LIFETIME_DOC_PREFIX}${
    /^[a-z0-9][a-z0-9-]{0,39}$/.test(orgId)
      ? orgId
      : `_${createHash("sha256").update(orgId).digest("hex").slice(0, 16)}`
  }`;

const keyOf = (sessionId: string, branch: string, what: "a" | "p", id: string): string =>
  `${sessionId}|${branch}|${what}|${id}`;

export class WaitLifetime {
  private readonly held = new Map<string, OrgLifetime>();
  private lookedAt = 0;

  constructor(private readonly deps: LifetimeDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private org(orgId: string): OrgLifetime {
    let o = this.held.get(orgId);
    if (o) return o;
    o = { hours: null, since: {} };
    const doc = this.deps.store.readDoc(docOf(orgId)) as Partial<OrgLifetime> | null;
    if (doc && typeof doc === "object") {
      if (typeof doc.hours === "number" && doc.hours > 0) o.hours = doc.hours;
      if (doc.since && typeof doc.since === "object")
        for (const [k, at] of Object.entries(doc.since))
          if (typeof at === "number") o.since[k] = at;
    }
    this.held.set(orgId, o);
    return o;
  }

  private write(orgId: string): void {
    try {
      this.deps.store.writeDoc(docOf(orgId), { orgId, ...this.org(orgId) });
    } catch (err) {
      this.deps.log?.(
        `lifetime: ${orgId} not written: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Another process wrote the documents: they are read again when next asked for. */
  reload(changed: readonly string[]): void {
    if (changed.some((n) => n.startsWith(LIFETIME_DOC_PREFIX))) this.held.clear();
  }

  policy(orgId: string): LifetimePolicy {
    return { hours: this.org(orgId).hours };
  }

  /**
   * Set a workspace's lifetime: `{ hours: 72 }`, `{ on: true }` for the default, `{ hours:
   * null }` or `{ on: false }` for none. Anything else is refused with a sentence.
   */
  setPolicy(orgId: string, raw: unknown): LifetimePolicy {
    const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    if (!body) throw new LifetimeError(400, "Send the lifetime as an object: hours, or on.");
    for (const key of Object.keys(body))
      if (key !== "hours" && key !== "on")
        throw new LifetimeError(
          400,
          `"${key}" is not part of the lifetime. A request names hours (a number, or null for none) or on.`,
        );
    let hours: number | null;
    if (body.hours === undefined)
      hours = body.on === true ? DEFAULT_LIFETIME_HOURS : body.on === false ? null : Number.NaN;
    else if (body.hours === null || body.on === false) hours = null;
    else hours = typeof body.hours === "number" ? body.hours : Number.NaN;
    if (
      hours !== null &&
      !(Number.isInteger(hours) && hours >= MIN_LIFETIME_HOURS && hours <= MAX_LIFETIME_HOURS)
    )
      throw new LifetimeError(
        400,
        `A lifetime is a whole number of hours from ${MIN_LIFETIME_HOURS} to ${MAX_LIFETIME_HOURS.toLocaleString("en-US")}, or none.`,
      );
    const o = this.org(orgId);
    if (o.hours === hours) return { hours };
    // Turned on or off: no clock is kept from before. What already waits when it is turned
    // on is counted from the next look, not from when it was asked.
    if (hours === null || o.hours === null) o.since = {};
    o.hours = hours;
    this.write(orgId);
    this.lookedAt = 0;
    return { hours };
  }

  /** A request begins to wait: the wall clock of it is kept. */
  onSessionEvent(orgId: string, sessionId: string, e: SessionEvent): void {
    const key =
      e.kind === "approval.requested"
        ? keyOf(sessionId, e.branch, "a", e.payload.approvalId)
        : e.kind === "plan.proposed"
          ? keyOf(sessionId, e.branch, "p", e.payload.planId)
          : null;
    if (!key) return;
    const o = this.org(orgId);
    if (o.hours === null || o.since[key] !== undefined) return;
    o.since[key] = this.now();
    this.write(orgId);
  }

  /**
   * One look through the open sessions of the workspaces that set a lifetime: a request that
   * has waited its lifetime is expired in its session's log, and nothing is approved. Answers
   * how many expired. Called often; it looks at most every half minute.
   */
  sweep(now = this.now(), force = false): number {
    if (!force && now >= this.lookedAt && now - this.lookedAt < LOOK_EVERY_MS) return 0;
    this.lookedAt = now;
    let expired = 0;
    for (const org of this.deps.orgs.orgs.orgs) {
      const o = this.org(org.id);
      if (o.hours === null) continue;
      const hours = o.hours;
      const waiting = new Set<string>();
      let changed = false;
      for (const team of org.teams)
        for (const project of team.projects) {
          const host = this.deps.projects.get(project.id);
          if (!host) continue;
          for (const [sessionId, h] of host.hosts) {
            const session = h.session;
            for (const branch of session.branches()) {
              const st = session.state(branch);
              const look = (what: "a" | "p", id: string) => {
                const key = keyOf(sessionId, branch, what, id);
                waiting.add(key);
                const since = o.since[key];
                if (since === undefined) {
                  o.since[key] = now;
                  changed = true;
                  return;
                }
                if (now - since < hours * HOUR_MS) return;
                try {
                  const e =
                    what === "a"
                      ? session.expireApproval(branch, id, hours)
                      : session.expirePlan(branch, id, hours);
                  if (e) expired += 1;
                } catch (err) {
                  this.deps.log?.(
                    `lifetime: ${sessionId} not expired: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              };
              for (const a of Object.values(st.approvals))
                if (a.status === "pending") look("a", a.id);
              for (const p of Object.values(st.plans)) if (p.status === "proposed") look("p", p.id);
            }
          }
        }
      // What no longer waits in an open session is forgotten: answered, expired, or its
      // session came to rest with it settled.
      for (const key of Object.keys(o.since)) {
        if (waiting.has(key)) continue;
        const sessionId = key.slice(0, key.indexOf("|"));
        // A session that is not open here cannot be looked at: its clock is kept.
        if (!this.isOpen(org, sessionId)) continue;
        delete o.since[key];
        changed = true;
      }
      if (changed) this.write(org.id);
    }
    return expired;
  }

  private isOpen(org: { teams: { projects: { id: string }[] }[] }, sessionId: string): boolean {
    for (const team of org.teams)
      for (const project of team.projects) {
        const host = this.deps.projects.get(project.id);
        if (!host) continue;
        for (const [id] of host.hosts) if (id === sessionId) return true;
      }
    return false;
  }
}

export interface LifetimeApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  lifetime: WaitLifetime;
  /** Read the shared documents again right before a change is written. */
  fresh?: (() => Promise<void>) | undefined;
  /** Record an admin's act in the workspace's audit trail. */
  audit: (orgId: string, by: string | null, act: string, note: string) => void;
}

const LIFETIME_PATH = /^\/api\/governance\/([^/]+)\/lifetime$/;
const NO_WORKSPACE = "That workspace does not exist.";

/**
 * `GET /api/governance/:org/lifetime` (anyone in the workspace reads the setting) and `PUT`
 * (an admin sets it). False when the URL is not this route.
 */
export function handleLifetimeApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: LifetimeApiContext,
  json: (code: number, body: unknown) => boolean,
): boolean {
  const m = url.pathname.match(LIFETIME_PATH);
  if (!m) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  if (!ctx.auth.acceptsSharedToken(bearerOf(req, url))) return json(401, { error: "unauthorized" });
  const orgId = decodeURIComponent(m[1] as string);
  const inIt = () =>
    ctx.orgs.orgs.orgs.some((o) => o.id === orgId) && ctx.orgs.canSee(userId, orgId);
  if (!inIt()) return json(404, { error: NO_WORKSPACE });
  // A one-organisation server nobody gave a users.json is its owner's own, as everywhere.
  const admin = () =>
    ctx.orgs.isOrgAdmin(userId, orgId) || (!ctx.orgs.strict && ctx.orgs.users.size === 0);
  const view = () => ({
    lifetime: ctx.lifetime.policy(orgId),
    canManage: admin(),
    defaultHours: DEFAULT_LIFETIME_HOURS,
  });
  if (method === "GET") return json(200, view());
  if (method !== "PUT") return json(405, { error: "GET or PUT" });
  const refuse = () =>
    json(403, { error: "Only an admin of the workspace can set the lifetime of what waits." });
  if (!admin()) return refuse();
  void (async () => {
    try {
      const body = await readJson(req);
      await ctx.fresh?.();
      if (who?.verified) ctx.orgs.resolve(who);
      if (!inIt()) return json(404, { error: NO_WORKSPACE });
      if (!admin()) return refuse();
      const before = ctx.lifetime.policy(orgId).hours;
      const next = ctx.lifetime.setPolicy(orgId, body);
      if (before !== next.hours)
        ctx.audit(
          orgId,
          userId,
          "lifetime set",
          next.hours === null
            ? "Lifetime turned off: an approval or a plan nobody answers waits until somebody does"
            : `Lifetime set: an approval or a plan nobody answers expires after ${next.hours} hours`,
        );
      return json(200, view());
    } catch (err) {
      const status =
        err instanceof LifetimeError
          ? err.status
          : typeof (err as { status?: unknown }).status === "number"
            ? ((err as { status: number }).status as number)
            : 500;
      return json(status, { error: err instanceof Error ? err.message : String(err) });
    }
  })();
  return true;
}
