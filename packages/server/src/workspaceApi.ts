/**
 * Workspaces over HTTP: a company's own org on the server, its people, its invitations, and
 * the model key it brings (keys.ts, models.ts).
 *
 *   GET    /api/workspaces                       the caller's workspaces with their role, the
 *                                                teams and projects, and what each runs on
 *   POST   /api/workspaces            { name }   make one; the caller is its admin
 *   PUT    /api/workspaces/:org       { name }   rename (admin)
 *   GET    /api/workspaces/:org/members?q=&role=&limit=&offset=
 *            a page of the members (50 unless asked, 200 at most), filtered by name, address
 *            or id and by role, with how many there are in all; for an admin, the invitations too
 *   PUT    /api/workspaces/:org/members/:user { role }   admin or member (admin)
 *   DELETE /api/workspaces/:org/members/:user    remove a member (admin), or leave (oneself)
 *   POST   /api/workspaces/:org/invites { role?, email? }   an invitation link; the token is
 *                                                answered once (admin)
 *   DELETE /api/workspaces/:org/invites/:id      withdraw it (admin)
 *   GET    /api/workspaces/:org/invites?q=&state=&limit=&offset=   a page of the invitations
 *                                                (admin); `state=open` keeps the open ones
 *   POST   /api/workspaces/:org/teams    { name }            add a team (admin)
 *   POST   /api/workspaces/:org/projects { name, teamId? }   add a project (admin)
 *   GET    /api/workspaces/:org/model            what the workspace runs on; never the key
 *   PUT    /api/workspaces/:org/model { key?, model? }   connect or replace the key, or pick
 *                                                the default model (admin)
 *   DELETE /api/workspaces/:org/model            disconnect the key (admin)
 *   POST   /api/workspaces/:org/model/check      ask the provider again whether the key works
 *   GET    /api/workspaces/:org/models           the models the key can use (admin)
 *   GET    /api/invites/:token                   what the link leads to
 *   POST   /api/invites/:token/accept            join
 *
 * Every route needs a person. On a server of workspaces a route under a workspace answers
 * only its members (404 for anyone else, so a workspace's existence is not disclosed); on a
 * one-org server the reads are open as the rest of that server is and the writes need an
 * admin of the org in users.json. Dev-mode writes need the shared token, as everywhere, and
 * so do the reads of the members and of the key. In every mode a person's address is
 * answered to the workspace's own people, and which key it is (its last characters, who
 * connected it) to its admins.
 */
import type { IncomingMessage } from "node:http";
import { MODEL_ID_PATTERN } from "@henosis/fleet";
import { DEFAULT_CLAUDE_MODEL, type KeyCheck } from "@henosis/runner";
import type { Auth, Principal } from "./auth.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import { cleanKey, type KeyStatus, type KeyVault } from "./keys.js";
import type { ModelFactory, ModelSource } from "./models.js";
import { type OrgRegistry, WorkspaceError, type WorkspaceRole } from "./orgs.js";

/** Members on one page of `GET /api/workspaces/:org/members`, and the most one request may ask for. */
export const MEMBERS_PAGE = 50;
export const MEMBERS_PAGE_MAX = 200;

/** A whole number from the query, at least 0 and at most `max`; `fallback` when absent or not one. */
/** Open invitations a members answer carries, rows on one page of the invitations, and the most one request may ask for. */
export const INVITES_IN_MEMBERS = 10;
export const INVITES_PAGE = 50;
export const INVITES_PAGE_MAX = 200;

export function intParam(url: URL, key: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(key);
  const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

export const WORKSPACES_PATH =
  /^\/api\/workspaces(?:\/([^/]+)(?:\/(members|invites|teams|projects|model|models)(?:\/([^/]+))?)?)?$/;
export const INVITE_PATH = /^\/api\/invites\/([^/]+)(?:\/(accept))?$/;

export interface WorkspaceApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  vault: KeyVault;
  models: ModelFactory;
  /** Ask the provider whether a key works (and can use a model); skipped when offline. */
  checkKey: (key: string, model?: string) => Promise<KeyCheck>;
  /** The models a key can use, as the provider lists them. */
  listModels: (key: string) => Promise<{ id: string; name: string }[]>;
  /** Whether provider calls are blocked (HENOSIS_OFFLINE): a key is then kept unchecked. */
  offline: () => boolean;
  /** A display name for a person users.json does not know. */
  nameOf: (userId: string) => string | null;
  /** Called after a workspace was made, so the server can open its chat and memory. */
  onCreated?: ((orgId: string) => void) | undefined;
  /** Called after a person was taken out of a workspace (or left), so their open sockets let go of it. */
  onRemoved?: ((orgId: string, userId: string) => void) | undefined;
  /** Called after a person's role in a workspace changed, so what they may do follows at once. */
  onRole?: ((orgId: string, userId: string) => void) | undefined;
  /**
   * Read the shared documents again, right before a change is written: a request that waited
   * (on its body, on the provider) changes the documents as they are now, not as they were
   * when it arrived. Absent on a store one process owns.
   */
  fresh?: (() => Promise<void>) | undefined;
  /**
   * An admin's act, for the audit trail (governance.ts `recordAdmin`): a short word for what
   * was done and one sentence that says it. Never a key, a token or an invitation's link.
   */
  audit?: ((orgId: string, by: string | null, act: string, note: string) => void) | undefined;
  /** Called after a workspace connected a model key (governance.ts says so when no limit is set). */
  onKey?: ((orgId: string) => void) | undefined;
  /**
   * Directory sync (scim.ts): why a person the company's directory manages is not changed by
   * hand, as a sentence; null when they may be.
   */
  managed?:
    | ((
        orgId: string,
        userId: string,
        what: "role" | "remove",
        more?: { self?: boolean },
      ) => string | null)
    | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

/** What a workspace runs on, as Settings and the session read it. */
export interface WorkspaceModelView extends KeyStatus {
  /** `workspace`: its own key. `server`: the server owner's model. `demo`: the scripted stand-in. */
  source: ModelSource;
  /** The model id the workspace's agents run on right now. */
  running: string;
  /** The provider's default, which an empty `model` means. */
  defaultModel: string;
  /** Whether the caller may connect, replace or remove the key. */
  canManage: boolean;
  /** Whether this server can keep keys at all. */
  storage: boolean;
  /**
   * Provider calls are switched off here (HENOSIS_OFFLINE): a key is kept but nobody asked
   * the provider about it, so `status: "ok"` says only that it was stored.
   */
  offline: boolean;
  addedByName: string | null;
}

const STATUS = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const;

function fail(json: Json, err: unknown): boolean {
  if (err instanceof WorkspaceError) return json(STATUS[err.code], { error: err.message });
  if (err instanceof RequestError) return json(err.status, { error: err.message });
  return json(500, { error: err instanceof Error ? err.message : String(err) });
}

/** What every answer about a workspace says to a person outside it. */
const NO_WORKSPACE = "That workspace does not exist.";

export function workspaceModelView(
  ctx: Pick<WorkspaceApiContext, "orgs" | "vault" | "models" | "nameOf" | "offline">,
  orgId: string,
  userId: string | null,
): WorkspaceModelView {
  // The workspace's default provider (providersApi.ts); Anthropic's row while it connected none.
  const status = ctx.vault.describe(orgId, ctx.vault.defaultProvider(orgId) ?? "anthropic");
  const admin = ctx.orgs.isOrgAdmin(userId, orgId);
  // Which key it is (its last characters, who connected it) is for the people who manage it.
  const by = admin ? status.addedBy : null;
  return {
    ...status,
    last4: admin ? status.last4 : null,
    addedBy: by,
    source: ctx.models.source(orgId),
    running: ctx.models.sessionModelName(orgId),
    defaultModel: DEFAULT_CLAUDE_MODEL,
    canManage: admin,
    storage: ctx.vault.configured,
    offline: ctx.offline(),
    addedByName: by ? (ctx.orgs.user(by)?.name ?? ctx.nameOf(by) ?? null) : null,
  };
}

function workspaceView(ctx: WorkspaceApiContext, orgId: string, userId: string | null) {
  const org = ctx.orgs.orgs.orgs.find((o) => o.id === orgId);
  if (!org) throw new WorkspaceError("not_found", NO_WORKSPACE);
  return {
    id: org.id,
    name: org.name,
    role: ctx.orgs.orgRole(userId, orgId),
    teams: org.teams.map((t) => ({
      id: t.id,
      name: t.name,
      projects: t.projects.map((p) => ({ id: p.id, name: p.name })),
    })),
    members: ctx.orgs.members(orgId).length,
    model: workspaceModelView(ctx, orgId, userId),
  };
}

/** Handle the workspace and invitation routes; false when the URL is neither. */
export function handleWorkspaceApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: WorkspaceApiContext,
  json: Json,
): boolean {
  const inv = url.pathname.match(INVITE_PATH);
  const m = inv ? null : url.pathname.match(WORKSPACES_PATH);
  if (!inv && !m) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  const write = method !== "GET";
  // On a one-org server the reads are open, as the rest of that server is, except the two that
  // name people's addresses and the key: where its owner set a shared token, they ask for it.
  const guarded = !ctx.orgs.strict && m !== null && /^(members|model|models)$/.test(m[2] ?? "");
  if ((write || guarded) && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  const fresh = async () => {
    await ctx.fresh?.();
    // What a verified token says of the person is remembered again after the documents were read.
    if (who?.verified) ctx.orgs.resolve(who);
  };
  const seed = {
    userId,
    // A verified token names the person; a dev-mode client says its own display name.
    name: who?.name ?? url.searchParams.get("name")?.trim().slice(0, 80) ?? ctx.nameOf(userId),
    email: who?.email ?? null,
  };
  const run = (work: () => Promise<boolean> | boolean): boolean => {
    try {
      const out = work();
      if (out instanceof Promise) void out.catch((err: unknown) => fail(json, err));
      return true;
    } catch (err) {
      return fail(json, err);
    }
  };
  const personName = (id: string): string => ctx.orgs.user(id)?.name ?? ctx.nameOf(id) ?? id;

  if (inv) {
    const token = decodeURIComponent(inv[1] as string);
    return run(() => {
      if (inv[2] === "accept") {
        if (method !== "POST") return json(405, { error: "POST" });
        const was = ctx.orgs.isMember(userId, ctx.orgs.inviteByToken(token)?.workspace.id ?? "");
        const workspace = ctx.orgs.acceptInvite(token, seed);
        if (!was)
          ctx.audit?.(
            workspace.id,
            userId,
            "member joined",
            `${personName(userId)} joined by invitation`,
          );
        ctx.onCreated?.(workspace.id);
        return json(200, { workspace: workspaceView(ctx, workspace.id, userId) });
      }
      const found = ctx.orgs.inviteByToken(token);
      if (!found) return json(404, { error: "This invitation does not exist." });
      return json(200, {
        workspace: found.workspace,
        role: found.invite.role,
        state: found.invite.state,
        email: found.invite.email,
        expiresAt: found.invite.expiresAt,
        invitedBy: ctx.orgs.user(found.invite.createdBy)?.name ?? null,
        member: ctx.orgs.isMember(userId, found.workspace.id),
        // An invitation for an address is for the person whose sign-in proved that address
        // (the same rule accepting it applies), so the page offers Join only to them.
        forYou: !found.invite.email || found.invite.email === seed.email?.trim().toLowerCase(),
      });
    });
  }

  const [, rawOrg, part, rawItem] = m as RegExpMatchArray;
  if (!rawOrg) {
    return run(async () => {
      if (method === "POST") {
        if (!ctx.orgs.strict)
          throw new WorkspaceError(
            "forbidden",
            "This server holds one organisation. Whoever runs it sets its teams and projects.",
          );
        const body = await readJson(req);
        await fresh();
        const org = ctx.orgs.createWorkspace(seed, typeof body.name === "string" ? body.name : "");
        ctx.audit?.(org.id, userId, "workspace made", `${personName(userId)} made the workspace`);
        ctx.onCreated?.(org.id);
        ctx.log?.(`workspaces: ${userId} made ${org.id}`);
        return json(201, { workspace: workspaceView(ctx, org.id, userId) });
      }
      const mine = ctx.orgs.orgs.orgs.filter((o) => ctx.orgs.isMember(userId, o.id));
      // A one-org server shows its orgs to a person it has not placed, as the rest of it does.
      const shown = mine.length > 0 || ctx.orgs.strict ? mine : ctx.orgs.orgsFor(userId);
      return json(200, {
        tenancy: ctx.orgs.tenancy,
        canCreate: ctx.orgs.strict,
        workspaces: shown.map((o) => workspaceView(ctx, o.id, userId)),
      });
    });
  }

  const orgId = decodeURIComponent(rawOrg);
  const item = rawItem ? decodeURIComponent(rawItem) : null;
  // Outside the workspace it does not exist, as far as the answer says.
  if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId) || !ctx.orgs.canSee(userId, orgId))
    return json(404, { error: NO_WORKSPACE });
  // Whether the caller is an admin of the workspace as its documents say now; asked again
  // after anything that waited, so a role taken away meanwhile does not act.
  const isAdmin = () => ctx.orgs.isOrgAdmin(userId, orgId);
  const needAdmin = (what: string) => {
    if (!isAdmin())
      throw new WorkspaceError("forbidden", `Only an admin of the workspace can ${what}.`);
  };
  /** The request's body, then the documents as they are now, then the caller's standing again. */
  const bodyThenFresh = async (what: string): Promise<Record<string, unknown>> => {
    const body = await readJson(req);
    await fresh();
    if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId))
      throw new WorkspaceError("not_found", NO_WORKSPACE);
    needAdmin(what);
    return body;
  };

  return run(async () => {
    if (!part) {
      if (method === "PUT") {
        needAdmin("rename it");
        const body = await bodyThenFresh("rename it");
        ctx.orgs.renameWorkspace(orgId, typeof body.name === "string" ? body.name : "");
        ctx.audit?.(orgId, userId, "workspace renamed", "The workspace was renamed");
      } else if (method !== "GET") return json(405, { error: "GET or PUT" });
      return json(200, { workspace: workspaceView(ctx, orgId, userId) });
    }

    if (part === "members") {
      // People's addresses are for the people of the workspace.
      const inside = ctx.orgs.isMember(userId, orgId);
      // A page, never the whole workspace: the filter and the place in the list ride on the
      // request, also on one that changes a role or removes a person, so the answer to a
      // change is the page the person is looking at.
      const answer = () => {
        const all = ctx.orgs.members(orgId);
        const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
        const role = url.searchParams.get("role");
        const matched = all.filter((p) => {
          if ((role === "admin" || role === "member") && p.role !== role) return false;
          if (!q) return true;
          return (
            p.name.toLowerCase().includes(q) ||
            p.id.toLowerCase().includes(q) ||
            Boolean(inside && p.email?.toLowerCase().includes(q))
          );
        });
        const limit = Math.max(1, intParam(url, "limit", MEMBERS_PAGE, MEMBERS_PAGE_MAX));
        let offset = intParam(url, "offset", 0, Number.MAX_SAFE_INTEGER);
        // A page that emptied (its last person was removed) is answered as the one before it.
        if (offset > 0 && offset >= matched.length)
          offset = Math.max(0, Math.floor((matched.length - 1) / limit) * limit);
        return json(200, {
          // People's addresses are for the people of the workspace.
          members: matched
            .slice(offset, offset + limit)
            .map((p) => (inside ? p : { ...p, email: null })),
          total: all.length,
          matched: matched.length,
          admins: all.filter((p) => p.role === "admin").length,
          offset,
          next: offset + limit < matched.length ? offset + limit : null,
          // The invitations still open: the ones an admin can act on, the newest few and
          // how many there are. The rest are read by page (GET .../invites). A used or
          // withdrawn one is in the audit trail, not in every answer about the members.
          ...openInvites(),
          canManage: isAdmin(),
        });
      };
      function openInvites(): { invites: unknown[]; invitesOpen: number } {
        if (!isAdmin()) return { invites: [], invitesOpen: 0 };
        const open = ctx.orgs.invitesOf(orgId).filter((i) => i.state === "open");
        return { invites: open.slice(0, INVITES_IN_MEMBERS), invitesOpen: open.length };
      }
      if (!item) return method === "GET" ? answer() : json(405, { error: "GET" });
      if (method === "PUT") {
        needAdmin("change a role");
        const body = await bodyThenFresh("change a role");
        if (body.role !== "admin" && body.role !== "member")
          throw new WorkspaceError("invalid", "A role is admin or member.");
        const before = ctx.orgs.orgRole(item, orgId);
        const held = before !== body.role ? ctx.managed?.(orgId, item, "role") : null;
        if (held) throw new WorkspaceError("conflict", held);
        ctx.orgs.setOrgRole(orgId, item, body.role as WorkspaceRole);
        if (before !== body.role)
          ctx.audit?.(
            orgId,
            userId,
            "role changed",
            `${personName(item)} made ${body.role === "admin" ? "an admin" : "a member"} of the workspace`,
          );
        ctx.onRole?.(orgId, item);
        return answer();
      }
      if (method === "DELETE") {
        if (item !== userId) needAdmin("remove a member");
        const held = ctx.managed?.(orgId, item, "remove", { self: item === userId });
        if (held) throw new WorkspaceError("conflict", held);
        const gone = personName(item);
        ctx.orgs.removeMember(orgId, item);
        ctx.audit?.(
          orgId,
          userId,
          item === userId ? "member left" : "member removed",
          item === userId ? `${gone} left the workspace` : `${gone} removed from the workspace`,
        );
        ctx.onRemoved?.(orgId, item);
        ctx.log?.(`workspaces: ${item} is out of ${orgId} (by ${userId})`);
        if (item === userId) return json(200, { left: true });
        return answer();
      }
      return json(405, { error: "PUT or DELETE" });
    }

    if (part === "invites") {
      needAdmin("invite people");
      // A page of the invitations, newest first. `q` is looked for in the address, the role
      // and the id; `state=open` keeps the ones an admin can still withdraw. The filter and
      // the place ride on a withdrawal too, so its answer is the page the admin is on.
      const page = () => {
        const all = ctx.orgs.invitesOf(orgId);
        const state = url.searchParams.get("state");
        const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
        const inState = state === "open" ? all.filter((i) => i.state === "open") : all;
        const matched = q
          ? inState.filter((i) =>
              [i.email ?? "", i.role, i.id].some((f) => f.toLowerCase().includes(q)),
            )
          : inState;
        const limit = Math.max(1, intParam(url, "limit", INVITES_PAGE, INVITES_PAGE_MAX));
        let offset = intParam(url, "offset", 0, Number.MAX_SAFE_INTEGER);
        if (offset > 0 && offset >= matched.length)
          offset = Math.max(0, Math.floor((matched.length - 1) / limit) * limit);
        return {
          invites: matched.slice(offset, offset + limit),
          total: inState.length,
          matched: matched.length,
          offset,
          next: offset + limit < matched.length ? offset + limit : null,
        };
      };
      if (method === "POST" && !item) {
        const body = await bodyThenFresh("invite people");
        const role = body.role === "admin" ? "admin" : "member";
        const email = typeof body.email === "string" && body.email.trim() ? body.email : undefined;
        const made = ctx.orgs.createInvite(orgId, userId, { role, email });
        ctx.audit?.(
          orgId,
          userId,
          "invitation made",
          `Invitation made for ${role === "admin" ? "an admin" : "a member"}${email ? ", for one address" : ", open to anyone with the link"}`,
        );
        return json(201, { invite: made.invite, token: made.token });
      }
      if (method === "DELETE" && item) {
        if (!ctx.orgs.revokeInvite(orgId, item))
          throw new WorkspaceError("not_found", "That invitation does not exist.");
        ctx.audit?.(orgId, userId, "invitation withdrawn", "An invitation was withdrawn");
        return json(200, page());
      }
      if (method === "GET" && !item) return json(200, page());
      return json(405, { error: "POST, or DELETE with an id" });
    }

    if (part === "teams" || part === "projects") {
      if (method !== "POST" || item) return json(405, { error: "POST" });
      const what = part === "teams" ? "add a team" : "add a project";
      needAdmin(what);
      const body = await bodyThenFresh(what);
      const name = typeof body.name === "string" ? body.name : "";
      if (part === "teams") {
        const made = ctx.orgs.createTeam(orgId, name);
        ctx.audit?.(orgId, userId, "team added", `Team ${made.name} added`);
      } else {
        const made = ctx.orgs.createProject(
          orgId,
          name,
          typeof body.teamId === "string" ? body.teamId : null,
        );
        ctx.audit?.(orgId, userId, "project added", `Project ${made.name} added`);
      }
      return json(201, { workspace: workspaceView(ctx, orgId, userId) });
    }

    if (part === "models") {
      if (method !== "GET") return json(405, { error: "GET" });
      needAdmin("list the models its key can use");
      const key = ctx.vault.key(orgId);
      if (!key || ctx.offline()) return json(200, { models: [] });
      try {
        return json(200, { models: await ctx.listModels(key) });
      } catch {
        return json(200, { models: [], error: "The provider could not be reached." });
      }
    }

    // part === "model"
    const view = () => json(200, { model: workspaceModelView(ctx, orgId, userId) });
    if (item === "check") {
      if (method !== "POST") return json(405, { error: "POST" });
      needAdmin("check its key");
      const key = ctx.vault.key(orgId);
      if (!key) throw new WorkspaceError("not_found", "The workspace has no key connected.");
      if (ctx.offline()) return view();
      const checked = await ctx.checkKey(key, ctx.vault.describe(orgId).model || undefined);
      // The provider took its time: the verdict is written on the keys as they are now, and
      // only if the key it is about is still the workspace's key.
      await fresh();
      if (ctx.vault.key(orgId) === key) {
        if (checked.ok) ctx.vault.mark(orgId, "ok");
        else if (checked.reason === "refused") ctx.vault.mark(orgId, "refused");
      }
      return json(200, {
        model: workspaceModelView(ctx, orgId, userId),
        ...(checked.ok ? {} : { error: checked.message, reason: checked.reason }),
      });
    }
    if (item) return json(404, { error: "not found" });
    if (method === "GET") return view();
    if (method === "DELETE") {
      needAdmin("disconnect its key");
      ctx.vault.remove(orgId);
      ctx.audit?.(orgId, userId, "key disconnected", "The model key was disconnected");
      ctx.log?.(`keys: ${userId} disconnected the key of ${orgId}`);
      return view();
    }
    if (method !== "PUT") return json(405, { error: "GET, PUT or DELETE" });
    needAdmin("connect a key");
    if (!ctx.vault.configured)
      return json(503, {
        error: "This server cannot keep keys yet: whoever runs it sets HENOSIS_KEYS_SECRET first.",
      });
    const body = await readJson(req);
    const model = typeof body.model === "string" ? body.model.trim().slice(0, 120) : undefined;
    if (model !== undefined && model !== "" && !MODEL_ID_PATTERN.test(model))
      throw new WorkspaceError("invalid", "A model is a model id, or empty for the default.");
    if (body.key === undefined) {
      if (model === undefined) throw new WorkspaceError("invalid", "A key or a model is required.");
      const key = ctx.vault.key(orgId);
      if (!key) throw new WorkspaceError("not_found", "Connect a key before picking its model.");
      if (model && !ctx.offline()) {
        const checked = await ctx.checkKey(key, model);
        if (!checked.ok)
          return json(checked.reason === "unreachable" ? 502 : 400, checkedBody(checked));
      }
      await fresh();
      needAdmin("connect a key");
      ctx.vault.setModel(orgId, model);
      ctx.audit?.(
        orgId,
        userId,
        "model changed",
        `The default model was set to ${model || "the provider's default"}`,
      );
      return view();
    }
    const key = cleanKey(body.key);
    if (!key)
      throw new WorkspaceError(
        "invalid",
        "That does not look like a key: paste it whole, on one line.",
      );
    if (!ctx.offline()) {
      const checked = await ctx.checkKey(key, model || undefined);
      if (!checked.ok)
        return json(checked.reason === "unreachable" ? 502 : 400, checkedBody(checked));
    }
    // The check waited on the provider: the key is added to the keys as they are now, so a key
    // another workspace connected meanwhile stays, and by a person who is still an admin.
    await fresh();
    needAdmin("connect a key");
    ctx.vault.set(orgId, key, { userId, ...(model !== undefined ? { model } : {}) });
    ctx.audit?.(orgId, userId, "key connected", "A model key was connected");
    ctx.onKey?.(orgId);
    ctx.log?.(`keys: ${userId} connected a key for ${orgId}`);
    return view();
  });
}

function checkedBody(checked: Exclude<KeyCheck, { ok: true }>) {
  return { error: checked.message, reason: checked.reason };
}
