/**
 * A workspace's network policy over HTTP (network.ts; docs/21_network_and_guard.md).
 *
 *   GET    /api/workspaces/:org/network                 the allowed hosts, the mode and the guard;
 *                                                       for an admin, the refused attempts and
 *                                                       the requests to allow a host too
 *   PUT    /api/workspaces/:org/network { mode?, guard?, providerCode? }   allowlist or open;
 *                                                       rules or model; whether agents may run
 *                                                       code in the model provider's own
 *                                                       sandbox, true or false (admin)
 *   POST   /api/workspaces/:org/network/hosts { host }  allow a host (admin); a host that does
 *                                                       not read as one is a 400 with the sentence
 *   DELETE /api/workspaces/:org/network/hosts/:entry    take it off the list (admin)
 *   POST   /api/workspaces/:org/network/requests { host, sessionId? }   ask the admins to allow
 *                                                       a host; each gets a notification that
 *                                                       opens the setting with the host filled in
 *   DELETE /api/workspaces/:org/network/refused/:id     take a refused attempt or a request off
 *                                                       the card without allowing it (admin)
 *
 * The same door as workspaceApi.ts: every route needs a person; on a server of workspaces a
 * route answers only the workspace's members and says 404 to anyone else, so nothing of its
 * policy, of what its agents tried to reach or of who asked is told outside it; on a one-org
 * server reads are open as the rest of that server is and writes need the shared token.
 */
import type { IncomingMessage } from "node:http";
import { type EgressPolicy, type GuardMode, MAX_EGRESS_HOSTS } from "@henosis/runner";
import type { Auth, Principal } from "./auth.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import {
  type AllowRequest,
  NetworkError,
  type RefusedRow,
  type WorkspaceNetwork,
} from "./network.js";
import type { NotificationInput } from "./notify.js";
import type { OrgRegistry } from "./orgs.js";

export const NETWORK_PATH =
  /^\/api\/workspaces\/([^/]+)\/network(?:\/(hosts|requests|refused)(?:\/([^/]+))?)?$/;

export interface NetworkApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  network: WorkspaceNetwork;
  /** File a notification for a person (notify.ts). */
  notify: (userId: string, input: NotificationInput) => void;
  /** Mark every notification with one of these tags as dealt with. */
  settle: (tags: string[]) => void;
  /** Whether the guard's model screen has a model to ask for this workspace. */
  screenAvailable: (orgId: string) => boolean;
  /**
   * Whether the model the workspace's sessions run on right now has a sandbox at its provider
   * (packages/runner/src/providerCode.ts). Absent reads as no.
   */
  runsCode?: ((orgId: string) => boolean) | undefined;
  /** The workspace and the title of a session, or null when no session has that id. */
  sessionOf: (sessionId: string) => { orgId: string; projectId: string; title: string } | null;
  nameOf: (userId: string) => string | null;
  /** Read the shared documents again right before a change is written (workspaceApi.ts). */
  fresh?: (() => Promise<void>) | undefined;
  /** An admin's act, for the audit trail (governance.ts `recordAdmin`): a word and a sentence. */
  audit?: ((orgId: string, by: string | null, act: string, note: string) => void) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

/** What Settings, Workspace, Network shows. */
export interface NetworkView {
  egress: EgressPolicy;
  /** The workspace has set no policy of its own: this is what the server starts every workspace with. */
  inherited: boolean;
  guard: GuardMode;
  /** The model screen needs the workspace's own key; false means every screened call asks a person. */
  screenAvailable: boolean;
  /** A server of workspaces: inside addresses are refused whatever the list says. */
  strict: boolean;
  /** Whether agents may run code in the model provider's own sandbox. Off until an admin turns it on. */
  providerCode: boolean;
  /** Whether the model the workspace's sessions run on has such a sandbox; without one the setting does nothing. */
  providerCodeAvailable: boolean;
  canManage: boolean;
  maxHosts: number;
  /** For an admin: the last refused attempts, newest first. Empty for a member. */
  refused: RefusedRow[];
  /** For an admin: who asked for which host. Empty for a member. */
  requests: AllowRequest[];
}

const NO_WORKSPACE = "That workspace does not exist.";
const STATUS = { invalid: 400, conflict: 409, not_found: 404 } as const;

/** The notification tag of a request to allow a host; allowing the host settles it. */
export const allowTag = (orgId: string, host: string) => `network:${orgId}:${host}`;

export function networkView(
  ctx: Pick<NetworkApiContext, "orgs" | "network" | "screenAvailable" | "runsCode">,
  orgId: string,
  userId: string | null,
): NetworkView {
  const admin = ctx.orgs.isOrgAdmin(userId, orgId);
  return {
    egress: ctx.network.egress(orgId),
    inherited: !ctx.network.hasOwnEgress(orgId),
    guard: ctx.network.guard(orgId),
    screenAvailable: ctx.screenAvailable(orgId),
    strict: ctx.orgs.strict,
    providerCode: ctx.network.providerCode(orgId),
    providerCodeAvailable: ctx.runsCode?.(orgId) ?? false,
    canManage: admin,
    maxHosts: MAX_EGRESS_HOSTS,
    refused: admin ? ctx.network.refused(orgId) : [],
    requests: admin ? ctx.network.requests(orgId) : [],
  };
}

/** Handle the network routes of a workspace; false when the URL is not one of them. */
export function handleNetworkApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: NetworkApiContext,
  json: Json,
): boolean {
  const m = url.pathname.match(NETWORK_PATH);
  if (!m) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  // A one-org server: its writes ask for the shared token where its owner set one.
  if (method !== "GET" && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  const orgId = decodeURIComponent(m[1] as string);
  const part = m[2] ?? null;
  const item = m[3] ? decodeURIComponent(m[3]) : null;
  const exists = () => ctx.orgs.orgs.orgs.some((o) => o.id === orgId);
  // Outside the workspace it does not exist, as far as the answer says.
  if (!exists() || !ctx.orgs.canSee(userId, orgId)) return json(404, { error: NO_WORKSPACE });
  const fail = (err: unknown): boolean => {
    if (err instanceof NetworkError) return json(STATUS[err.code], { error: err.message });
    if (err instanceof RequestError) return json(err.status, { error: err.message });
    return json(500, { error: err instanceof Error ? err.message : String(err) });
  };
  const view = (code = 200, more: Record<string, unknown> = {}) =>
    json(code, { network: networkView(ctx, orgId, userId), ...more });
  /** The body, then the documents as they are now, then the caller's standing again. */
  const body = async (admin: boolean): Promise<Record<string, unknown> | null> => {
    const parsed = method === "DELETE" ? {} : await readJson(req);
    await ctx.fresh?.();
    if (who?.verified) ctx.orgs.resolve(who);
    if (!exists() || !ctx.orgs.canSee(userId, orgId)) {
      json(404, { error: NO_WORKSPACE });
      return null;
    }
    if (admin && !ctx.orgs.isOrgAdmin(userId, orgId)) {
      json(403, { error: "Only an admin of the workspace can change what its agents reach." });
      return null;
    }
    return parsed;
  };
  const run = (work: () => Promise<boolean>): boolean => {
    void work().catch(fail);
    return true;
  };

  if (!part) {
    if (method === "GET") return view();
    if (method !== "PUT") return json(405, { error: "GET or PUT" });
    return run(async () => {
      const b = await body(true);
      if (!b) return true;
      if (b.mode === undefined && b.guard === undefined && b.providerCode === undefined)
        throw new NetworkError("invalid", "A mode, a guard or providerCode is required.");
      if (b.providerCode !== undefined) {
        const on = ctx.network.setProviderCode(orgId, b.providerCode);
        ctx.audit?.(
          orgId,
          userId,
          "provider code set",
          on
            ? "Agents may run code in the model provider's own sandbox"
            : "Agents may no longer run code in the model provider's own sandbox",
        );
        ctx.log?.(
          `network: ${userId} turned code at the provider ${on ? "on" : "off"} for ${orgId}`,
        );
      }
      if (b.mode !== undefined) {
        ctx.network.setMode(orgId, b.mode);
        ctx.audit?.(
          orgId,
          userId,
          "network policy set",
          `Outbound access set to ${String(b.mode)}`,
        );
        ctx.log?.(`network: ${userId} set ${orgId} to ${String(b.mode)}`);
      }
      if (b.guard !== undefined) {
        ctx.network.setGuard(orgId, b.guard);
        ctx.audit?.(orgId, userId, "guard set", `The guard was set to ${String(b.guard)}`);
        ctx.log?.(`network: ${userId} set the guard of ${orgId} to ${String(b.guard)}`);
      }
      return view();
    });
  }

  if (part === "hosts") {
    if (method === "POST" && !item)
      return run(async () => {
        const b = await body(true);
        if (!b) return true;
        const { entry } = ctx.network.allow(orgId, b.host);
        ctx.settle([allowTag(orgId, entry)]);
        ctx.audit?.(orgId, userId, "host allowed", `${entry} added to the allowed hosts`);
        ctx.log?.(`network: ${userId} allowed ${entry} for ${orgId}`);
        return view(201, { entry });
      });
    if (method === "DELETE" && item)
      return run(async () => {
        if (!(await body(true))) return true;
        ctx.network.remove(orgId, item);
        ctx.audit?.(orgId, userId, "host removed", `${item} removed from the allowed hosts`);
        ctx.log?.(`network: ${userId} removed ${item} from ${orgId}`);
        return view();
      });
    return json(405, { error: "POST, or DELETE with a host" });
  }

  if (part === "refused") {
    if (method !== "DELETE" || !item) return json(405, { error: "DELETE with an id" });
    return run(async () => {
      if (!(await body(true))) return true;
      ctx.network.dismiss(orgId, item);
      return view();
    });
  }

  // part === "requests": a person in the workspace asks its admins to allow a host.
  if (method !== "POST" || item) return json(405, { error: "POST" });
  return run(async () => {
    const b = await body(false);
    if (!b) return true;
    const person = ctx.orgs.user(userId);
    const byName =
      who?.name ??
      person?.name ??
      (typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : null) ??
      ctx.nameOf(userId) ??
      userId;
    // A session is named only when it is one of this workspace's.
    const asked = typeof b.sessionId === "string" ? ctx.sessionOf(b.sessionId) : null;
    const session = asked && asked.orgId === orgId ? asked : null;
    const made = ctx.network.request(
      orgId,
      b.host,
      { userId, name: byName },
      {
        projectId: session?.projectId ?? null,
        sessionId: session && typeof b.sessionId === "string" ? b.sessionId : null,
      },
    );
    const org = ctx.orgs.orgs.orgs.find((o) => o.id === orgId);
    const admins = ctx.orgs.members(orgId).filter((p) => p.role === "admin");
    for (const admin of admins)
      ctx.notify(admin.id, {
        kind: "blocked",
        who: byName,
        verb: "asks you to allow",
        what: `${made.host}.`,
        code: made.host,
        body: `${org?.name ?? orgId} · ${
          session ? `an agent was refused it in ${session.title}` : "an agent was refused it"
        }`,
        link: "henosis://inbox",
        // The setting, with the host filled in.
        route: `#/settings?workspace=${encodeURIComponent(orgId)}&allow=${encodeURIComponent(made.host)}`,
        tag: allowTag(orgId, made.host),
        ref: made.id,
      });
    ctx.log?.(`network: ${userId} asked ${admins.length} admin(s) of ${orgId} for ${made.host}`);
    return json(201, { request: made, notified: admins.length });
  });
}
