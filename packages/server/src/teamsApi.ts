/**
 * A company's structure over HTTP: who is in which team and who leads it, what happens to a
 * leaver's private sessions, and the directory mapping of a one-organisation server.
 *
 *   GET    /api/workspaces/:org/people?q=&team=&limit=&offset=
 *            a page of the workspace's people with their teams, the teams with their size and
 *            leads, and whether teams place people here yet
 *   PUT    /api/workspaces/:org/teams/:team/members/:user { role }
 *            place a person of the workspace in a team as `member` or `lead`
 *            (an admin, or a lead of that team)
 *   DELETE /api/workspaces/:org/teams/:team/members/:user
 *            take them out of the team (an admin, a lead of that team, or the person)
 *   GET    /api/workspaces/:org/orphans
 *            private sessions whose owner is no longer in the workspace (admin)
 *   POST   /api/workspaces/:org/orphans/:session/take
 *            the admin takes one over: it becomes theirs to read, share or open (admin)
 *   GET    /api/sso          the directory mapping of a one-organisation server (its admins)
 *   PUT    /api/sso { sso }  set it, or remove it with null (its admins)
 *
 * A team places people once it has a member (orgs.ts `teamPlaces`): the people in it then
 * contribute in its projects, a lead owns there, and everyone else in the workspace reads
 * them. A team nobody was placed in stays open to the whole workspace, as before.
 *
 * Every route needs a person. A route under a workspace answers only its members (404 for
 * anyone else, so a workspace's existence is not disclosed). Every change is a row of the
 * audit trail.
 */
import type { IncomingMessage } from "node:http";
import type { Auth, Principal } from "./auth.js";
import type { Governance } from "./governance.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import type { NotificationInput } from "./notify.js";
import { type OrgRegistry, type PersonPlace, WorkspaceError } from "./orgs.js";
import { PRIVATE_TITLE, type SessionPrivacy } from "./privacy.js";

export const TEAM_MEMBERS_PATH = /^\/api\/workspaces\/([^/]+)\/teams\/([^/]+)\/members\/([^/]+)$/;
export const PEOPLE_PATH = /^\/api\/workspaces\/([^/]+)\/people$/;
export const ORPHANS_PATH = /^\/api\/workspaces\/([^/]+)\/orphans(?:\/([^/]+)\/(take))?$/;
export const SSO_PATH = "/api/sso";

export const PEOPLE_PAGE = 50;
export const PEOPLE_PAGE_MAX = 200;
/** From this many people on, a workspace with one admin is asked to name a second. */
export const SECOND_ADMIN_FROM = 3;

export interface TeamsApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  privacy: SessionPrivacy;
  governance: Governance;
  notify: (userId: string, input: NotificationInput) => void;
  nameOf: (userId: string) => string;
  /** Called after a person's place in a workspace changed, so what they may do follows at once. */
  onRole?: ((orgId: string, userId: string) => void) | undefined;
  /** Read the shared documents again right before a change is written (workspaceApi.ts). */
  fresh?: (() => Promise<void>) | undefined;
  /**
   * Directory sync (scim.ts): why a person's place in a team that comes from the company's
   * directory is not changed by hand, as a sentence; null when it may be.
   */
  managed?:
    | ((orgId: string, userId: string, what: "team", more: { teamId: string }) => string | null)
    | undefined;
  /** Whether the company's directory took this person out (their private sessions may be taken over). */
  gone?: ((orgId: string, userId: string) => boolean) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

const NO_WORKSPACE = "That workspace does not exist.";
const STATUS = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const;

/** What the people route answers. */
export interface PeoplePage {
  people: PersonPlace[];
  total: number;
  offset: number;
  next: number | null;
  teams: { id: string; name: string; members: number; leads: { id: string; name: string }[] }[];
  /** Whether any team here has members yet (false: every member contributes everywhere). */
  placing: boolean;
  canManage: boolean;
  /** The teams the caller leads: they manage who is in those. */
  leads: string[];
  members: number;
  admins: number;
  /** For an admin: the workspace has several people and one admin, and should name a second. */
  suggestSecondAdmin: boolean;
}

/** A private session whose owner has left the workspace. */
export interface Orphan {
  sessionId: string;
  projectId: string;
  projectName: string;
  ownerId: string;
  ownerName: string;
  /** How many people of the workspace it is still shared with. */
  shared: number;
  at: number;
}

function intOf(url: URL, key: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(key);
  const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

/** The private sessions of a workspace whose owner is not in it any more. */
export function orphansOf(
  ctx: Pick<TeamsApiContext, "orgs" | "privacy" | "nameOf" | "gone">,
  orgId: string,
): Orphan[] {
  const out: Orphan[] = [];
  // Only where membership is definite. On a one-organisation server a person its files do not
  // name still works there on trust, so "not a member" does not mean "gone": there only a
  // person the company's directory took out is.
  if (!ctx.orgs.strict && !ctx.gone) return out;
  for (const [sessionId, r] of ctx.privacy.entries()) {
    const ref = ctx.orgs.project(r.projectId);
    if (!ref || ref.orgId !== orgId || ctx.orgs.isMember(r.ownerId, orgId)) continue;
    if (!ctx.orgs.strict && !ctx.gone?.(orgId, r.ownerId)) continue;
    out.push({
      sessionId,
      projectId: r.projectId,
      projectName: ref.name,
      ownerId: r.ownerId,
      ownerName: ctx.nameOf(r.ownerId),
      shared: r.shared.filter((id) => ctx.orgs.isMember(id, orgId)).length,
      at: r.at,
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Handle the routes above; false when the URL is none of them. */
export function handleTeamsApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: TeamsApiContext,
  json: Json,
): boolean {
  const team = url.pathname.match(TEAM_MEMBERS_PATH);
  const people = team ? null : url.pathname.match(PEOPLE_PATH);
  const orphans = team || people ? null : url.pathname.match(ORPHANS_PATH);
  const sso = url.pathname === SSO_PATH;
  if (!team && !people && !orphans && !sso) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  // A one-org server in dev mode: where its owner set a shared token, every route here asks
  // for it (people's addresses, who leads what, the directory mapping).
  if (!ctx.auth.acceptsSharedToken(bearerOf(req, url))) return json(401, { error: "unauthorized" });
  const fail = (err: unknown): boolean => {
    if (err instanceof WorkspaceError) return json(STATUS[err.code], { error: err.message });
    if (err instanceof RequestError) return json(err.status, { error: err.message });
    return json(500, { error: err instanceof Error ? err.message : String(err) });
  };
  const run = (work: () => Promise<boolean> | boolean): boolean => {
    try {
      const out = work();
      if (out instanceof Promise) void out.catch(fail);
      return true;
    } catch (err) {
      return fail(err);
    }
  };
  const fresh = async () => {
    await ctx.fresh?.();
    if (who?.verified) ctx.orgs.resolve(who);
  };

  if (sso) {
    return run(async () => {
      if (ctx.orgs.strict)
        return json(409, {
          error:
            "A server of workspaces has no directory mapping: each workspace invites its own people and places them in its teams.",
        });
      // Whoever may change it: an admin of an organisation here. A server nobody gave a
      // users.json, in dev mode, is its owner's own; under real sign-in nobody is an admin on trust.
      const admin = () =>
        ctx.orgs.orgs.orgs.some((o) => ctx.orgs.isOrgAdmin(userId, o.id)) ||
        (ctx.auth.mode === "dev" && ctx.orgs.users.size === 0);
      if (!admin())
        return json(403, {
          error: "Only an admin of the organisation reads or sets the directory mapping.",
        });
      if (method === "GET") return json(200, { sso: ctx.orgs.sso, canManage: true });
      if (method !== "PUT") return json(405, { error: "GET or PUT" });
      const body = await readJson(req);
      await fresh();
      if (!admin())
        throw new WorkspaceError(
          "forbidden",
          "Only an admin of the organisation reads or sets the directory mapping.",
        );
      for (const key of Object.keys(body))
        if (key !== "sso")
          throw new WorkspaceError(
            "invalid",
            `"${key}" is not part of this request. Send { "sso": the mapping }, or { "sso": null } to remove it.`,
          );
      if (body.sso === undefined)
        throw new WorkspaceError(
          "invalid",
          'Send { "sso": the mapping }, or { "sso": null } to remove it.',
        );
      const next = ctx.orgs.setSso(body.sso);
      const groups = next
        ? Object.keys(next.orgs).length +
          Object.keys(next.teams).length +
          Object.keys(next.projects).length
        : 0;
      for (const o of ctx.orgs.orgs.orgs)
        ctx.governance.recordAdmin(
          o.id,
          userId,
          "directory mapping set",
          next
            ? `Directory mapping set: ${groups} ${groups === 1 ? "group places" : "groups place"} people`
            : "Directory mapping removed: directory groups place nobody",
        );
      ctx.log?.(`sso: ${userId} ${next ? "set" : "removed"} the directory mapping`);
      return json(200, { sso: next, canManage: true });
    });
  }

  const m = (team ?? people ?? orphans) as RegExpMatchArray;
  const orgId = decodeURIComponent(m[1] as string);
  const org = () => ctx.orgs.orgs.orgs.find((o) => o.id === orgId);
  // Outside the workspace it does not exist, as far as the answer says.
  if (!org() || !ctx.orgs.canSee(userId, orgId)) return json(404, { error: NO_WORKSPACE });
  const isAdmin = () => ctx.orgs.isOrgAdmin(userId, orgId);

  if (people) {
    if (method !== "GET") return json(405, { error: "GET" });
    return run(() => {
      const inside = ctx.orgs.isMember(userId, orgId);
      const all = ctx.orgs.people(orgId);
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const inTeam = url.searchParams.get("team");
      const matched = all.filter((p) => {
        if (
          inTeam === "none"
            ? p.teams.length > 0
            : inTeam && !p.teams.some((t) => t.teamId === inTeam)
        )
          return false;
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) || Boolean(inside && p.email?.toLowerCase().includes(q))
        );
      });
      const limit = Math.max(1, intOf(url, "limit", PEOPLE_PAGE, PEOPLE_PAGE_MAX));
      const offset = intOf(url, "offset", 0, Number.MAX_SAFE_INTEGER);
      const admins = all.filter((p) => p.role === "admin").length;
      const page: PeoplePage = {
        // People's addresses are for the people of the workspace.
        people: matched
          .slice(offset, offset + limit)
          .map((p) => (inside ? p : { ...p, email: null })),
        total: matched.length,
        offset,
        next: offset + limit < matched.length ? offset + limit : null,
        teams: (org()?.teams ?? []).map((t) => {
          const of = all.filter((p) => p.teams.some((x) => x.teamId === t.id));
          return {
            id: t.id,
            name: t.name,
            members: of.length,
            leads: of
              .filter((p) => p.teams.some((x) => x.teamId === t.id && x.role !== "member"))
              .map((p) => ({ id: p.id, name: p.name })),
          };
        }),
        placing: ctx.orgs.teamsPlace(orgId),
        canManage: isAdmin(),
        leads: ctx.orgs.teamsLedBy(userId, orgId),
        members: all.length,
        admins,
        suggestSecondAdmin: isAdmin() && admins === 1 && all.length >= SECOND_ADMIN_FROM,
      };
      return json(200, page);
    });
  }

  if (team) {
    const teamId = decodeURIComponent(team[2] as string);
    const target = decodeURIComponent(team[3] as string);
    if (method !== "PUT" && method !== "DELETE") return json(405, { error: "PUT or DELETE" });
    return run(async () => {
      const body = method === "PUT" ? await readJson(req) : {};
      await fresh();
      const now = org();
      if (!now || !ctx.orgs.canSee(userId, orgId))
        throw new WorkspaceError("not_found", NO_WORKSPACE);
      const found = now.teams.find((t) => t.id === teamId);
      if (!found) throw new WorkspaceError("not_found", "That team is not in this workspace.");
      // Who may change a team: an admin of the workspace, a lead of that team, and a person
      // taking themselves out. Nobody makes themselves a lead: a lead already is one.
      const may =
        isAdmin() ||
        ctx.orgs.leadsTeam(userId, teamId) ||
        (method === "DELETE" && target === userId);
      if (!may)
        throw new WorkspaceError(
          "forbidden",
          `Only an admin of the workspace or a lead of ${found.name} can change who is in it.`,
        );
      const name = ctx.orgs.user(target)?.name ?? ctx.nameOf(target);
      const held = ctx.managed?.(orgId, target, "team", { teamId });
      if (held) throw new WorkspaceError("conflict", held);
      if (method === "DELETE") {
        const was = ctx.orgs.user(target)?.teams.some((t) => t.teamId === teamId);
        ctx.orgs.setTeamPlace(orgId, teamId, target, null);
        if (was)
          ctx.governance.recordAdmin(
            orgId,
            userId,
            "team changed",
            target === userId ? `${name} left ${found.name}` : `${name} taken out of ${found.name}`,
          );
      } else {
        for (const key of Object.keys(body))
          if (key !== "role")
            throw new WorkspaceError(
              "invalid",
              `"${key}" is not part of this request. Send { "role": "member" } or { "role": "lead" }.`,
            );
        if (body.role !== "member" && body.role !== "lead")
          throw new WorkspaceError("invalid", "A team role is member or lead.");
        ctx.orgs.setTeamPlace(orgId, teamId, target, body.role);
        ctx.governance.recordAdmin(
          orgId,
          userId,
          "team changed",
          body.role === "lead"
            ? `${name} made a lead of ${found.name}`
            : `${name} made a member of ${found.name}`,
        );
      }
      ctx.onRole?.(orgId, target);
      ctx.log?.(`teams: ${userId} set ${target} in ${teamId} of ${orgId}`);
      const person = ctx.orgs.people(orgId).find((p) => p.id === target) ?? null;
      return json(200, { person, placing: ctx.orgs.teamsPlace(orgId) });
    });
  }

  // orphans
  const sessionId = m[2] ? decodeURIComponent(m[2]) : null;
  return run(async () => {
    const needAdmin = () => {
      if (!isAdmin())
        throw new WorkspaceError(
          "forbidden",
          "Only an admin of the workspace takes over the private sessions of someone who left.",
        );
    };
    needAdmin();
    if (!sessionId) {
      if (method !== "GET") return json(405, { error: "GET" });
      return json(200, { orphans: orphansOf(ctx, orgId) });
    }
    if (method !== "POST") return json(405, { error: "POST" });
    await fresh();
    if (!org() || !ctx.orgs.canSee(userId, orgId))
      throw new WorkspaceError("not_found", NO_WORKSPACE);
    needAdmin();
    const orphan = orphansOf(ctx, orgId).find((o) => o.sessionId === sessionId);
    // A private session whose owner is still here is theirs: to an admin it does not exist.
    if (!orphan) throw new WorkspaceError("not_found", "That session does not exist.");
    ctx.privacy.takeOver(sessionId, userId);
    const me = ctx.nameOf(userId);
    ctx.governance.recordAdmin(
      orgId,
      userId,
      "session taken over",
      `${me} took over a private session of ${orphan.ownerName}, who is no longer in the workspace`,
      { projectId: orphan.projectId, sessionId },
    );
    // Said to the workspace's admins: nobody reads a leaver's private work unseen.
    for (const p of ctx.orgs.members(orgId)) {
      if (p.role !== "admin" || p.id === userId) continue;
      ctx.notify(p.id, {
        kind: "mention",
        who: me,
        verb: "took over",
        what: `a private session of ${orphan.ownerName}.`,
        body: `${me} took over a private session of ${orphan.ownerName}, who is no longer in the workspace. It is ${me}'s to read, share or open now. The audit trail has the row.`,
        link: "henosis://inbox",
        route: `#/audit/${encodeURIComponent(orgId)}`,
        tag: `takeover:${orgId}:${sessionId}`,
      });
    }
    ctx.log?.(`privacy: ${userId} took over ${sessionId} of ${orgId} from ${orphan.ownerId}`);
    return json(200, {
      taken: { sessionId, projectId: orphan.projectId, title: PRIVATE_TITLE },
      orphans: orphansOf(ctx, orgId),
    });
  });
}
