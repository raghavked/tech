/**
 * Team skills over HTTP (docs/22_skills.md): the library of one workspace.
 *
 *   GET    /api/skills/:org                    every skill (without bodies of old versions),
 *                                              the workspace's setting, and what the caller may do
 *   POST   /api/skills/:org                    { name, description, body, kind?, projectId? }
 *                                              write one by hand: a member proposes, a lead's is active
 *   PUT    /api/skills/:org/settings           { autoKeep }   keep drafts automatically (admin)
 *   GET    /api/skills/:org/export             every skill that is not retired, as a bundle
 *   POST   /api/skills/:org/import             { bundle } or { markdown }: a bundle, or one SKILL.md
 *   GET    /api/skills/:org/session/:session   what a session shows: its proposals, the prompt
 *                                              it may offer to save, the saved prompts in scope
 *   POST   /api/skills/:org/session/:session/prompt   keep the session's directive as a prompt
 *   GET    /api/skills/:org/:skill             one skill with its history and uses
 *   PUT    /api/skills/:org/:skill             { name?, description?, body?, projectId?, note? }
 *                                              edit: a new version (lead or admin)
 *   POST   /api/skills/:org/:skill/keep        make a proposal active (lead or admin)
 *   POST   /api/skills/:org/:skill/retire      dismiss a proposal, retire an active skill (lead or admin)
 *   POST   /api/skills/:org/:skill/restore     bring a retired skill back (lead or admin)
 *   GET    /api/skills/:org/:skill/SKILL.md    the skill in the open format, as a download
 *
 * Skills belong to one workspace. Every route needs a person; on a server of workspaces a
 * route answers only the workspace's members (404 for anyone else, so neither a workspace nor
 * a skill of it is disclosed), and a session is answered only inside the workspace its project
 * is in. Members read and propose; leads and admins keep, edit and retire: an admin of the
 * workspace, a lead or manager of one of its teams, a lead or admin of one of its projects. On
 * a one-org server with no users.json everyone is taken on trust, as the first person in owns a
 * session there. Writes need the shared token in dev mode, as everywhere.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { deriveProjectRole } from "@henosis/fleet";
import type { Session } from "@henosis/kernel";
import { MAIN_BRANCH } from "@henosis/protocol";
import type { Auth, Principal } from "./auth.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import type { OrgRegistry } from "./orgs.js";
import { promptOffer, type SkillWatcher } from "./skillCapture.js";
import {
  cleanSkillName,
  importEntries,
  type Skill,
  type SkillActor,
  SkillError,
  type SkillRegistry,
  skillMarkdown,
} from "./skills.js";

export const SKILLS_PATH = /^\/api\/skills\/([^/]+)(?:\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?)?$/;

/** A person's standing in a workspace's library. */
export type SkillStanding = "admin" | "lead" | "member";

export interface SkillsApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  registry: SkillRegistry;
  watcher: SkillWatcher;
  /** A display name for a person users.json does not know. */
  nameOf: (userId: string) => string | null;
  /** Whether the project's own ledger has the person as a lead or admin (a one-org server's rule). */
  ledgerLead: (orgId: string, userId: string) => boolean;
  /** A session of this workspace, opened; null when the workspace has no session of that id. */
  sessionOf: (orgId: string, sessionId: string) => { projectId: string; session: Session } | null;
  /** A skill was kept, dismissed or retired: what was raised about it is settled everywhere. */
  settled?: ((skill: Skill) => void) | undefined;
  /** Read the shared documents again before a write; absent on a store one process owns. */
  fresh?: (() => Promise<void>) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

/** The caller is in the workspace but may not do this. */
class ForbiddenError extends Error {}

/** Ids the system writes under: never a person's. */
const NOT_A_PERSON =
  /^(curator|agent|system|council|anonymous|unknown|capture|auto)$|^(model|session|agent):/;

const NO_WORKSPACE = "That workspace does not exist.";
const NO_SKILL = "That skill does not exist.";
const STATUS = { invalid: 400, not_found: 404, conflict: 409 } as const;

/**
 * What a person may do in a workspace's library, or null when they may not look inside it.
 * See the module comment for the rule.
 */
export function skillStanding(
  ctx: Pick<SkillsApiContext, "orgs" | "ledgerLead">,
  userId: string | null,
  orgId: string,
): SkillStanding | null {
  const org = ctx.orgs.orgs.orgs.find((o) => o.id === orgId);
  if (!org || !userId || NOT_A_PERSON.test(userId)) return null;
  if (!ctx.orgs.canSee(userId, orgId)) return null;
  const u = ctx.orgs.user(userId);
  // A one-org server: a person users.json does not know is a member on trust, and where there
  // is no users.json at all, everyone leads, as the first person in owns a session.
  if (!u) return ctx.orgs.strict ? null : ctx.orgs.users.size === 0 ? "lead" : "member";
  if (ctx.orgs.isOrgAdmin(userId, orgId)) return "admin";
  if (ctx.orgs.canManageAgents(userId, orgId)) return "lead";
  const leads = org.teams.some((t) =>
    t.projects.some((p) => {
      const role = deriveProjectRole(u, { orgId, teamId: t.id, projectId: p.id });
      return role === "lead" || role === "admin";
    }),
  );
  if (leads) return "lead";
  // On a server of workspaces authority is what identity gives now, never a rank a ledger remembers.
  if (!ctx.orgs.strict && ctx.ledgerLead(orgId, userId)) return "lead";
  return "member";
}

/** A skill as the list shows it: everything but the bodies of its earlier versions and its uses. */
export function skillRow(s: Skill) {
  const { history, uses, ...rest } = s;
  const last = uses[uses.length - 1];
  return { ...rest, versions: history.length + 1, lastUsedAt: last?.at ?? null };
}

function fail(json: Json, err: unknown): boolean {
  if (err instanceof SkillError) return json(STATUS[err.code], { error: err.message });
  if (err instanceof RequestError) return json(err.status, { error: err.message });
  return json(500, { error: err instanceof Error ? err.message : String(err) });
}

/** Handle the skills routes; false when the URL is not one of them. */
export function handleSkillsApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  who: Principal | null,
  ctx: SkillsApiContext,
  json: Json,
): boolean {
  const m = url.pathname.match(SKILLS_PATH);
  if (!m) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  if (method !== "GET" && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  const part = (i: number) => (m[i] ? decodeURIComponent(m[i] as string) : null);
  const orgId = part(1) as string;
  const [a, b, c] = [part(2), part(3), part(4)];
  // Outside the workspace it does not exist, as far as the answer says.
  const standing = () => skillStanding(ctx, userId, orgId);
  if (!standing()) return json(404, { error: NO_WORKSPACE });
  const { registry } = ctx;
  const me = (): SkillActor => ({
    id: userId,
    name: who?.name ?? ctx.orgs.user(userId)?.name ?? ctx.nameOf(userId) ?? userId,
  });
  const leads = () => {
    const s = standing();
    return s === "lead" || s === "admin";
  };
  const can = () => ({
    propose: standing() !== null,
    manage: leads(),
    admin: standing() === "admin",
  });
  /** The request's body, then the documents as they are now, then the caller's standing again. */
  const bodyThenFresh = async (): Promise<Record<string, unknown>> => {
    const body = await readJson(req);
    await ctx.fresh?.();
    if (!standing()) throw new SkillError("not_found", NO_WORKSPACE);
    return body;
  };
  const needLead = (what: string) => {
    if (!leads()) throw new ForbiddenError(`Only a lead or an admin of the workspace can ${what}.`);
  };
  const projectIn = (raw: unknown): string | null => {
    if (raw === null || raw === undefined || raw === "") return null;
    const ref = typeof raw === "string" ? ctx.orgs.project(raw) : null;
    if (!ref || ref.orgId !== orgId)
      throw new SkillError("invalid", "That project is not in this workspace.");
    return ref.projectId;
  };
  const listing = () =>
    json(200, {
      orgId,
      skills: registry.list(orgId).map(skillRow),
      settings: { autoKeep: registry.autoKeep(orgId) },
      can: can(),
    });
  const run = (work: () => Promise<boolean> | boolean): boolean => {
    const refuse = (err: unknown) =>
      err instanceof ForbiddenError ? json(403, { error: err.message }) : fail(json, err);
    try {
      const out = work();
      if (out instanceof Promise) void out.catch(refuse);
      return true;
    } catch (err) {
      return refuse(err);
    }
  };

  return run(async () => {
    if (a === null) {
      if (method === "GET") return listing();
      if (method !== "POST") return json(405, { error: "GET or POST" });
      const body = await bodyThenFresh();
      const skill = registry.create(
        orgId,
        {
          name: typeof body.name === "string" ? body.name : "",
          description: typeof body.description === "string" ? body.description : "",
          body: typeof body.body === "string" ? body.body : "",
          kind: body.kind === "prompt" ? "prompt" : "recipe",
          projectId: projectIn(body.projectId),
          origin: { kind: "hand" },
        },
        me(),
        leads() ? "active" : "proposed",
      );
      ctx.log?.(`skills: ${userId} wrote ${skill.name} in ${orgId} (${skill.status})`);
      return json(201, { skill, can: can() });
    }

    if (a === "settings" && b === null) {
      if (method !== "PUT") return json(405, { error: "PUT" });
      const body = await bodyThenFresh();
      if (standing() !== "admin")
        throw new ForbiddenError("Only an admin of the workspace can change how drafts are kept.");
      if (typeof body.autoKeep !== "boolean")
        throw new SkillError("invalid", "autoKeep is true or false.");
      registry.setAutoKeep(orgId, body.autoKeep);
      ctx.log?.(
        `skills: ${userId} set keep automatically ${body.autoKeep ? "on" : "off"} in ${orgId}`,
      );
      return listing();
    }

    if (a === "export" && b === null) {
      if (method !== "GET") return json(405, { error: "GET" });
      const name = ctx.orgs.orgs.orgs.find((o) => o.id === orgId)?.name ?? orgId;
      return json(200, registry.exportBundle(orgId, name));
    }

    if (a === "import" && b === null) {
      if (method !== "POST") return json(405, { error: "POST" });
      const body = await bodyThenFresh();
      const { entries, from } = importEntries(body);
      const made = registry.importSkills(
        orgId,
        entries,
        me(),
        leads() ? "active" : "proposed",
        from,
      );
      ctx.log?.(`skills: ${userId} imported ${made.length} into ${orgId}`);
      return json(201, { imported: made.map(skillRow), can: can() });
    }

    if (a === "session") {
      if (!b) return json(404, { error: "not found" });
      // A session is answered only inside the workspace its project is in.
      const found = ctx.sessionOf(orgId, b);
      if (!found) return json(404, { error: "That session does not exist." });
      const branchAsked = url.searchParams.get("branch") ?? MAIN_BRANCH;
      const branch = found.session.log.hasBranch(branchAsked) ? branchAsked : MAIN_BRANCH;
      const offerNow = () => {
        const offer = promptOffer(found.session.events(branch), found.session.state(branch));
        if (!offer) return null;
        // Once kept (or proposed), the same prompt is not offered again.
        const kept = registry
          .list(orgId)
          .some(
            (s) =>
              s.kind === "prompt" &&
              s.origin.sessionId === b &&
              s.origin.directive === offer.directive,
          );
        return kept ? null : offer;
      };
      if (c === "prompt") {
        if (method !== "POST") return json(405, { error: "POST" });
        const body = await bodyThenFresh();
        const offer = offerNow();
        if (!offer)
          throw new SkillError(
            "conflict",
            "This session has no prompt to save: it is kept already, or it was corrected since.",
          );
        const skill = registry.create(
          orgId,
          {
            name:
              cleanSkillName(typeof body.name === "string" ? body.name : "") ||
              cleanSkillName(offer.directive.split(/\s+/).slice(0, 6).join(" ")) ||
              "prompt",
            description:
              (typeof body.description === "string" && body.description.trim()) ||
              `A prompt that was approved first time with a rating of ${offer.rating}, in ${found.session.state(branch).title || b}.`,
            body: offer.directive,
            kind: "prompt",
            projectId: null,
            origin: {
              kind: "prompt",
              projectId: found.projectId,
              sessionId: b,
              sessionTitle: found.session.state(branch).title,
              branch,
              turn: offer.turn,
              directive: offer.directive,
              rating: offer.rating,
            },
          },
          me(),
          leads() ? "active" : "proposed",
        );
        ctx.log?.(`skills: ${userId} saved a prompt from ${b} in ${orgId} (${skill.status})`);
        return json(201, { skill, can: can() });
      }
      if (c !== null || method !== "GET") return json(404, { error: "not found" });
      const mine = registry.list(orgId).filter((s) => s.origin.sessionId === b);
      return json(200, {
        // The drafts drawn from this session that wait for a lead, and the ones already kept.
        proposals: mine
          .filter((s) => s.status === "proposed" && s.origin.kind === "session")
          .map(skillRow),
        kept: mine.filter((s) => s.status === "active").map(skillRow),
        offer: offerNow(),
        drafting: ctx.watcher.isDrafting(b),
        // The saved prompts a person can start from here.
        prompts: registry.inScope(orgId, found.projectId, "prompt").map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          body: s.body,
          byName: s.createdByName,
        })),
        can: can(),
      });
    }

    // /api/skills/:org/:skill[/keep|retire|restore|SKILL.md]
    const skill = registry.get(orgId, a);
    if (!skill) return json(404, { error: NO_SKILL });
    if (c !== null) return json(404, { error: "not found" });
    if (b === null) {
      if (method === "GET") return json(200, { skill, can: can() });
      if (method !== "PUT") return json(405, { error: "GET or PUT" });
      const body = await bodyThenFresh();
      needLead("edit a skill");
      const edited = registry.edit(
        orgId,
        skill.id,
        {
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          ...(typeof body.body === "string" ? { body: body.body } : {}),
          ...(body.projectId !== undefined ? { projectId: projectIn(body.projectId) } : {}),
          ...(typeof body.note === "string" ? { note: body.note } : {}),
        },
        me(),
      );
      return json(200, { skill: edited, can: can() });
    }
    if (b === "SKILL.md") {
      if (method !== "GET") return json(405, { error: "GET" });
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="SKILL.md"`,
        "access-control-allow-origin": "*",
      });
      res.end(skillMarkdown(skill));
      return true;
    }
    if (b !== "keep" && b !== "retire" && b !== "restore") return json(404, { error: "not found" });
    if (method !== "POST") return json(405, { error: "POST" });
    await bodyThenFresh();
    needLead(b === "keep" ? "keep a skill" : b === "retire" ? "retire a skill" : "restore a skill");
    const now = registry.get(orgId, skill.id);
    if (!now) return json(404, { error: NO_SKILL });
    if (b === "restore" && now.status !== "retired")
      throw new SkillError("conflict", "Only a retired skill can be restored.");
    if (b === "keep" && now.status === "retired")
      throw new SkillError("conflict", "That skill was retired. Restore it instead.");
    const changed =
      b === "retire" ? registry.retire(orgId, now.id, me()) : registry.keep(orgId, now.id, me());
    ctx.settled?.(changed);
    ctx.log?.(
      `skills: ${userId} ${b === "retire" ? "retired" : b === "keep" ? "kept" : "restored"} ${changed.name} in ${orgId}`,
    );
    return json(200, { skill: changed, can: can() });
  });
}
