/**
 * The desk and private sessions over HTTP (docs/25_desk_and_followups.md, docs/07).
 *
 *   POST /api/desk/:org/ask                       { question }  ask the desk from the home page
 *   GET  /api/desk/:org/questions                 the questions waiting on me, and mine that wait
 *   POST /api/desk/:org/questions/:id/answer      { answer, remember? }  (the person asked)
 *   GET  /api/desk/:org/followups                 the settings, my reminders, and for a lead
 *                                                 what is stale and who was reminded
 *   PUT  /api/desk/:org/followups                 the settings (a lead or admin)
 *   POST /api/desk/:org/followups/act             { key, action: "snooze" | "notMine" }
 *   POST /api/desk/:org/followups/sweep           look now (a lead or admin)
 *   POST /api/desk/:org/digest                    { projectId }  post a project's status digest
 *
 *   GET  /api/projects/:p/sessions/:s/privacy     whether a session is private, who it is shared
 *                                                 with, and whether the caller may change it
 *   PUT  /api/projects/:p/sessions/:s/privacy     { private, shared? }  (its owner)
 *
 * Every desk route belongs to one workspace and needs a person in it: anyone else is answered
 * 404, on a server of workspaces before the route is reached (`orgOfRoute`). A private session's
 * privacy route answers 404 to a person off its list, like every other route of that session.
 */
import type { IncomingMessage } from "node:http";
import type { Auth, Principal } from "./auth.js";
import { type Desk, DeskError, type Waiting } from "./desk.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import type { OrgRegistry } from "./orgs.js";
import { MAX_SESSION_SHARED_WITH, type SessionPrivacy } from "./privacy.js";

export const DESK_PATH = /^\/api\/desk\/([^/]+)\/([a-z]+)(?:\/([^/]+)(?:\/([a-z]+))?)?$/;
export const PRIVACY_PATH = /^\/api\/projects\/([^/]+)\/sessions\/([^/]+)\/privacy$/;

export interface DeskApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  desk: Desk;
  privacy: SessionPrivacy;
  nameOf: (userId: string) => string;
  /** Whether a person leads in a workspace (an admin, a team lead, a project lead). */
  leads: (orgId: string, userId: string) => boolean;
  /** Whether a person may look inside a project at all. */
  inProject: (userId: string, projectId: string) => boolean;
  /** A session's owner when it exists already; undefined when no session has that id. */
  ownerOf: (projectId: string, sessionId: string) => string | null | undefined;
  /** The people a session of this project can be shared with. */
  peopleOf: (projectId: string) => { id: string; name: string }[];
  /** A session's list changed: the sockets and the ledgers that showed it follow. */
  onPrivacy: (projectId: string, sessionId: string) => void;
  /**
   * Who came onto a private session's list and who went off it, and who changed it: the
   * people added are told once, by name (docs/30_notifications.md).
   */
  onShared?:
    | ((
        projectId: string,
        sessionId: string,
        change: { added: string[]; removed: string[] },
        by: string,
      ) => void)
    | undefined;
  fresh?: (() => Promise<void>) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

const NOT_A_PERSON =
  /^(curator|agent|system|council|anonymous|unknown|desk)$|^(model|session|agent):/;

function fail(json: Json, err: unknown): boolean {
  if (err instanceof DeskError) return json(err.status, { error: err.message });
  if (err instanceof RequestError) return json(err.status, { error: err.message });
  return json(500, { error: err instanceof Error ? err.message : String(err) });
}

/** Handle a desk or privacy route; false when `url` is neither. */
export function handleDeskApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: DeskApiContext,
  json: Json,
): boolean {
  const pm = url.pathname.match(PRIVACY_PATH);
  const dm = pm ? null : url.pathname.match(DESK_PATH);
  if (!pm && !dm) return false;
  const me = who?.userId ?? url.searchParams.get("user") ?? "";
  if (!me || NOT_A_PERSON.test(me)) return json(403, { error: "Sign in as a person first." });
  const write = req.method !== "GET";
  if (write && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  const body = async (): Promise<Record<string, unknown>> => {
    await ctx.fresh?.();
    return readJson(req);
  };

  if (pm) {
    const projectId = decodeURIComponent(pm[1] as string);
    const sessionId = decodeURIComponent(pm[2] as string);
    const ref = ctx.orgs.project(projectId);
    if (!ref || !ctx.inProject(me, projectId)) return json(404, { error: "not found" });
    const view = () => {
      const r = ctx.privacy.record(sessionId);
      const owner = ctx.ownerOf(projectId, sessionId);
      return {
        private: Boolean(r),
        ownerId: r?.ownerId ?? owner ?? null,
        shared: (r?.shared ?? []).map((id) => ({ id, name: ctx.nameOf(id) })),
        // Only its owner flips the switch; a session nobody made yet is its maker's to set.
        canChange: owner === undefined ? !r || r.ownerId === me : owner === me,
        people: ctx.peopleOf(projectId).filter((p) => p.id !== (r?.ownerId ?? owner ?? me)),
      };
    };
    if (!write) return json(200, view());
    if (req.method !== "PUT") return json(405, { error: "PUT" });
    void body()
      .then((b) => {
        const r = ctx.privacy.record(sessionId);
        if (r && r.projectId !== projectId) return json(404, { error: "not found" });
        const owner = ctx.ownerOf(projectId, sessionId);
        const mine = owner === undefined ? !r || r.ownerId === me : owner === me;
        if (!mine)
          return json(403, { error: "Only the session's owner makes it private or opens it." });
        const before = r?.shared ?? [];
        if (b.private === false) ctx.privacy.open(sessionId);
        else {
          if (b.private === true || !r)
            ctx.privacy.makePrivate(sessionId, { projectId, ownerId: me });
          if (Array.isArray(b.shared)) {
            const known = new Set(ctx.peopleOf(projectId).map((p) => p.id));
            const ids = b.shared.filter((x): x is string => typeof x === "string");
            if (ids.length > MAX_SESSION_SHARED_WITH)
              return json(400, {
                error: `A session is shared with ${MAX_SESSION_SHARED_WITH} people at most.`,
              });
            if (ids.some((id) => !known.has(id)))
              return json(400, { error: "A session is shared with people of its workspace." });
            ctx.privacy.share(sessionId, ids);
          }
        }
        ctx.onPrivacy(projectId, sessionId);
        const after = ctx.privacy.record(sessionId)?.shared ?? [];
        ctx.onShared?.(
          projectId,
          sessionId,
          {
            added: after.filter((id) => !before.includes(id)),
            removed: before.filter((id) => !after.includes(id)),
          },
          me,
        );
        return json(200, view());
      })
      .catch((err: unknown) => fail(json, err));
    return true;
  }

  const [, rawOrg, what, id, verb] = dm as unknown as [string, string, string, string?, string?];
  const orgId = decodeURIComponent(rawOrg);
  if (!ctx.orgs.orgs.orgs.some((o) => o.id === orgId) || !ctx.orgs.canSee(me, orgId))
    return json(404, { error: "That workspace does not exist." });
  const lead = ctx.leads(orgId, me);
  const name = ctx.nameOf(me);
  // A reader sees a waiting thing of a private session only when they are on its list.
  const sees = (w: Waiting) => !w.sessionId || ctx.privacy.reads(me, w.sessionId);
  const followups = () => ({
    policy: ctx.desk.followups(orgId),
    canEdit: lead,
    mine: ctx.desk.stale(orgId, sees, me),
    // The manager's view: what is stale across the workspace, and who was reminded.
    stale: lead ? ctx.desk.stale(orgId, (w) => sees(w) && !w.private) : [],
  });
  try {
    if (what === "ask" && req.method === "POST") {
      void body()
        .then(async (b) => {
          if (typeof b.question !== "string" || !b.question.trim())
            return json(400, { error: "Ask the desk a question." });
          const answer = await ctx.desk.ask(orgId, { userId: me, name }, b.question, {
            kind: "home",
          });
          return json(200, answer);
        })
        .catch((err: unknown) => fail(json, err));
      return true;
    }
    if (what === "questions" && !id && !write) return json(200, ctx.desk.questionsFor(orgId, me));
    if (what === "questions" && id && verb === "answer" && req.method === "POST") {
      void body()
        .then((b) => {
          const q = ctx.desk.answer(
            orgId,
            decodeURIComponent(id),
            me,
            typeof b.answer === "string" ? b.answer : "",
            b.remember !== false,
          );
          return json(200, { ok: true, remembered: Boolean(q.entryId) });
        })
        .catch((err: unknown) => fail(json, err));
      return true;
    }
    if (what === "followups" && !id) {
      if (!write) return json(200, followups());
      if (req.method !== "PUT") return json(405, { error: "PUT" });
      if (!lead) return json(403, { error: "A lead or an admin sets how the desk follows up." });
      void body()
        .then((b) => {
          ctx.desk.setFollowups(orgId, b);
          return json(200, followups());
        })
        .catch((err: unknown) => fail(json, err));
      return true;
    }
    if (what === "followups" && id === "act" && req.method === "POST") {
      void body()
        .then((b) => {
          if (typeof b.key !== "string" || (b.action !== "snooze" && b.action !== "notMine"))
            return json(400, { error: "key and action (snooze or notMine) are required" });
          ctx.desk.act(orgId, me, b.key, b.action);
          return json(200, followups());
        })
        .catch((err: unknown) => fail(json, err));
      return true;
    }
    if (what === "followups" && id === "sweep" && req.method === "POST") {
      if (!lead) return json(403, { error: "A lead or an admin asks the desk to look now." });
      const sent = ctx.desk.sweepOrg(orgId);
      return json(200, { sent, ...followups() });
    }
    if (what === "digest" && req.method === "POST") {
      void body()
        .then((b) => {
          const projectId = typeof b.projectId === "string" ? b.projectId : "";
          if (ctx.orgs.project(projectId)?.orgId !== orgId || !ctx.inProject(me, projectId))
            return json(404, { error: "That project does not exist." });
          return json(200, ctx.desk.digest(orgId, projectId));
        })
        .catch((err: unknown) => fail(json, err));
      return true;
    }
  } catch (err) {
    return fail(json, err);
  }
  return json(404, { error: "not found" });
}
