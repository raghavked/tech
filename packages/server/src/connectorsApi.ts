/**
 * A workspace's connectors over HTTP (connectors.ts; docs/24_connectors.md).
 *
 *   GET    /api/workspaces/:org/connectors              the connectors the person may know of:
 *                                                       the workspace's, their own, the ones
 *                                                       shared with them (an admin: all of them)
 *   POST   /api/workspaces/:org/connectors { name, url, token?, header?, scope }
 *                                                       add one. `workspace`: an admin, and the
 *                                                       host joins the allowed list in the same
 *                                                       step (`allowed` names the entry).
 *                                                       `personal`: any member, for themselves
 *   POST   /api/workspaces/:org/connectors/:id/check    ask it again what it offers
 *   PUT    /api/workspaces/:org/connectors/:id { tools?: { <name>: boolean }, sharedWith?: [userId] }
 *                                                       switch tools; share a personal one
 *   DELETE /api/workspaces/:org/connectors/:id          remove it and forget its token
 *   GET    /api/projects/:project/sessions/:session/connectors
 *                                                       the connectors a session uses right now
 *                                                       and the ones set aside, with the reason
 *
 * The same door as workspaceApi.ts: every route needs a person; on a server of workspaces a
 * route answers only the workspace's members and says 404 to anyone else, and a personal
 * connector the person may not know of is a 404 too. A token is never answered: its last four
 * characters are.
 */
import type { IncomingMessage } from "node:http";
import type { Auth, Principal } from "./auth.js";
import {
  ConnectorError,
  type ConnectorRegistry,
  type ConnectorView,
  type SessionConnectorsView,
} from "./connectors.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import type { OrgRegistry } from "./orgs.js";

export const CONNECTORS_PATH =
  /^\/api\/workspaces\/([^/]+)\/connectors(?:\/([^/]+)(?:\/(check))?)?$/;
export const SESSION_CONNECTORS_PATH = /^\/api\/projects\/([^/]+)\/sessions\/([^/]+)\/connectors$/;

export interface ConnectorsApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  registry: ConnectorRegistry;
  /** What a hosted session uses right now; null when the project holds no such session. */
  sessionView: (projectId: string, sessionId: string) => SessionConnectorsView | null;
  nameOf: (userId: string) => string | null;
  /** Read the shared documents again right before a change is written (workspaceApi.ts). */
  fresh?: (() => Promise<void>) | undefined;
  /** An admin's act, for the audit trail (governance.ts `recordAdmin`): a word and a sentence. */
  audit?: ((orgId: string, by: string | null, act: string, note: string) => void) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

/** What Settings shows: the connectors, and what the person may do. */
export interface ConnectorsListing {
  connectors: ConnectorView[];
  /** The person is an admin of the workspace: they add and manage its connectors. */
  canManage: boolean;
  /** Whether a token can be kept here (the server has a secret to seal it with). */
  configured: boolean;
  /** A server of workspaces: only public https hosts can be a connector. */
  strict: boolean;
  /** The people of the workspace a personal connector can be shared with. */
  people: { id: string; name: string }[];
  max: number;
}

const NO_WORKSPACE = "That workspace does not exist.";
const NO_CONNECTOR = "That connector does not exist.";
const STATUS = {
  invalid: 400,
  conflict: 409,
  not_found: 404,
  forbidden: 403,
  unconfigured: 409,
} as const;

export function connectorsListing(
  ctx: Pick<ConnectorsApiContext, "orgs" | "registry">,
  orgId: string,
  userId: string,
): ConnectorsListing {
  const admin = ctx.orgs.isOrgAdmin(userId, orgId);
  return {
    connectors: ctx.registry
      .visibleTo(orgId, userId, admin)
      .map((c) => ctx.registry.view(c, userId, admin)),
    canManage: admin,
    configured: ctx.registry.configured,
    strict: ctx.orgs.strict,
    people: ctx.orgs
      .members(orgId)
      .filter((p) => p.id !== userId)
      .map((p) => ({ id: p.id, name: p.name })),
    // How many more the person may add: the workspace's for an admin, their own otherwise.
    max: admin ? ctx.registry.limits.connectors : ctx.registry.limits.personalConnectors,
  };
}

/** Handle the connector routes; false when the URL is not one of them. */
export function handleConnectorsApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: ConnectorsApiContext,
  json: Json,
): boolean {
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");

  // A session's connectors: the tenancy of the project route already answered a stranger 404.
  const sm = url.pathname.match(SESSION_CONNECTORS_PATH);
  if (sm) {
    if (method !== "GET") return json(405, { error: "GET" });
    const projectId = decodeURIComponent(sm[1] as string);
    const ref = ctx.orgs.project(projectId);
    if (!ref || !ctx.orgs.canSee(userId, ref.orgId)) return json(404, { error: "not found" });
    const view = ctx.sessionView(projectId, decodeURIComponent(sm[2] as string));
    return json(200, view ?? { inUse: [], aside: [] });
  }

  const m = url.pathname.match(CONNECTORS_PATH);
  if (!m) return false;
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  // A one-org server: its writes ask for the shared token where its owner set one.
  if (method !== "GET" && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  const orgId = decodeURIComponent(m[1] as string);
  const id = m[2] ? decodeURIComponent(m[2]) : null;
  const check = m[3] === "check";
  const exists = () => ctx.orgs.orgs.orgs.some((o) => o.id === orgId);
  // Outside the workspace it does not exist, as far as the answer says.
  if (!exists() || !ctx.orgs.canSee(userId, orgId)) return json(404, { error: NO_WORKSPACE });
  const fail = (err: unknown): boolean => {
    if (err instanceof ConnectorError) return json(STATUS[err.code], { error: err.message });
    if (err instanceof RequestError) return json(err.status, { error: err.message });
    return json(500, { error: err instanceof Error ? err.message : String(err) });
  };
  const listing = (code = 200, more: Record<string, unknown> = {}) =>
    json(code, { ...connectorsListing(ctx, orgId, userId), ...more });
  /** The body, then the documents as they are now, then the caller's standing again. */
  const body = async (): Promise<Record<string, unknown> | null> => {
    const parsed = method === "DELETE" || check ? {} : await readJson(req);
    await ctx.fresh?.();
    if (who?.verified) ctx.orgs.resolve(who);
    if (!exists() || !ctx.orgs.canSee(userId, orgId)) {
      json(404, { error: NO_WORKSPACE });
      return null;
    }
    return parsed;
  };
  const run = (work: () => Promise<boolean>): boolean => {
    void work().catch(fail);
    return true;
  };
  const admin = () => ctx.orgs.isOrgAdmin(userId, orgId);
  /** The connector, when the person may know of it; whether they may manage it. */
  const find = (connectorId: string) => {
    const c = ctx.registry.visibleTo(orgId, userId, admin()).find((x) => x.id === connectorId);
    return c ? { c, view: ctx.registry.view(c, userId, admin()) } : null;
  };

  if (!id) {
    if (method === "GET") return listing();
    if (method !== "POST") return json(405, { error: "GET or POST" });
    return run(async () => {
      const b = await body();
      if (!b) return true;
      // The person's name for "Ana's Mailbox": what the sign-in says, else what the workspace
      // knows them as, else what the page that asked calls them; an id is not a name.
      const real = (n: string | null | undefined) => (n && n !== userId ? n : null);
      const name =
        real(who?.name) ??
        real(ctx.orgs.user(userId)?.name) ??
        real(ctx.nameOf(userId)) ??
        (typeof b.by === "string" && b.by.trim() ? b.by.trim().slice(0, 80) : null) ??
        userId;
      const { connector, allowed } = await ctx.registry.add(
        orgId,
        { userId, name, admin: admin() },
        b,
      );
      ctx.audit?.(
        orgId,
        userId,
        "connector added",
        connector.scope === "workspace"
          ? `Connector ${connector.name} added for the workspace`
          : `${name} added a connector of their own`,
      );
      return listing(201, {
        connector: ctx.registry.view(connector, userId, admin()),
        // The host that joined the workspace's allowed list in this step, when it was not there.
        allowed,
      });
    });
  }

  if (check) {
    if (method !== "POST") return json(405, { error: "POST" });
    return run(async () => {
      if (!(await body())) return true;
      const hit = find(id);
      if (!hit) return json(404, { error: NO_CONNECTOR });
      if (!hit.view.canManage)
        return json(403, { error: "Only whoever manages a connector can check it." });
      const checked = await ctx.registry.check(orgId, id);
      return listing(200, { connector: ctx.registry.view(checked, userId, admin()) });
    });
  }

  if (method === "PUT")
    return run(async () => {
      const b = await body();
      if (!b) return true;
      const hit = find(id);
      if (!hit) return json(404, { error: NO_CONNECTOR });
      if (!hit.view.canManage)
        return json(403, {
          error:
            hit.c.scope === "workspace"
              ? "Only an admin of the workspace can change its connectors."
              : "Only its owner can change a personal connector.",
        });
      if (b.tools === undefined && b.sharedWith === undefined)
        throw new ConnectorError("invalid", "Say which tools to switch or who to share it with.");
      if (b.tools !== undefined) {
        if (!b.tools || typeof b.tools !== "object" || Array.isArray(b.tools))
          throw new ConnectorError(
            "invalid",
            "tools is an object of tool names and true or false.",
          );
        ctx.registry.setTools(orgId, id, b.tools as Record<string, unknown>);
      }
      if (b.sharedWith !== undefined) ctx.registry.share(orgId, id, b.sharedWith);
      if (hit.c.scope === "workspace")
        ctx.audit?.(orgId, userId, "connector changed", `Connector ${hit.c.name} changed`);
      ctx.log?.(`connectors: ${userId} changed ${id} of ${orgId}`);
      return listing();
    });

  if (method === "DELETE")
    return run(async () => {
      if (!(await body())) return true;
      const hit = find(id);
      if (!hit) return json(404, { error: NO_CONNECTOR });
      // Its manager removes it; an admin may remove any connector of the workspace.
      if (!hit.view.canManage && !admin())
        return json(403, { error: "Only its owner or an admin can remove a connector." });
      ctx.registry.remove(orgId, id);
      ctx.audit?.(
        orgId,
        userId,
        "connector removed",
        hit.c.scope === "workspace"
          ? `Connector ${hit.c.name} removed from the workspace`
          : "A personal connector was removed",
      );
      ctx.log?.(`connectors: ${userId} removed ${id} from ${orgId}`);
      return listing();
    });

  return json(405, { error: "PUT or DELETE" });
}
