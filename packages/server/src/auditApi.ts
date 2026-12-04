/**
 * Governance over HTTP (docs/26_governance.md): the audit trail, spend limits, the workspace
 * export and retention, all of one workspace.
 *
 *   GET  /api/governance/:org                    what the caller may do here
 *   GET  /api/governance/:org/audit              a page of the trail (filters, `limit`, `offset`)
 *   GET  /api/governance/:org/audit.csv          the whole query as CSV, streamed
 *   GET  /api/governance/:org/audit.json         the whole query as JSON, streamed; with
 *                                                `limit` (and `offset`) either is one page of
 *                                                it, and `x-henosis-next` names the next offset
 *   GET  /api/governance/:org/verify?session=    recompute one session's hash chain
 *   GET  /api/governance/:org/verify?all=1       the same for every session in the query
 *   GET  /api/governance/:org/audit/projects?q=&limit=&offset=   the projects the reader may
 *                                                filter the trail by, a page at a time
 *   GET  /api/governance/:org/spend?q=&limit=&offset=   (the people are a page; see below)
 *   GET  /api/governance/:org/spend              the limits and this period's use
 *   PUT  /api/governance/:org/spend              set the limits (admin)
 *   GET  /api/governance/:org/retention          the retention setting and the next sweep
 *   PUT  /api/governance/:org/retention { days } set it (admin)
 *   GET  /api/governance/:org/hold               the legal holds on the workspace and its projects
 *   PUT  /api/governance/:org/hold { project?, on, reason }   place or lift one (admin)
 *   GET  /api/governance/:org/export.zip         everything the workspace created (admin)
 *   POST /api/governance/:org/sessions/:id/delete { confirm }   delete one session now (admin)
 *
 * Filters of the trail: `from`, `to` (ISO or ms), `person`, `agent` (a kind of run or an
 * agent's name), `project`, `session`, `action`, `dest`, `changed=1`.
 *
 * Who reads the trail: a workspace admin reads the workspace; a lead reads the projects they
 * lead; nobody else (403). Outside the workspace every route is 404, so a workspace's
 * existence is not disclosed. The export and every change are the admins'. A person reads
 * their own spend against their own limit, and the retention setting, as a member.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AUDIT_ACTIONS,
  AUDIT_CSV_COLUMNS,
  AUDIT_KINDS,
  type AuditRow,
  auditCsvLine,
  auditQueryOf,
} from "./audit.js";
import type { Auth, Principal } from "./auth.js";
import { type Governance, GovernanceError, SpendLimitError } from "./governance.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import type { OrgRegistry } from "./orgs.js";
import type { HenosisServer } from "./server.js";
import { writeWorkspaceArchive } from "./workspaceExport.js";
import { ZipWriter } from "./zip.js";

export const GOVERNANCE_PATH =
  /^\/api\/governance\/([^/]+)(?:\/(audit\/projects|audit|audit\.csv|audit\.json|verify|spend|retention|hold|export\.zip|sessions)(?:\/([^/]+)\/(delete))?)?$/;

export interface AuditApiContext {
  orgs: OrgRegistry;
  auth: Auth;
  governance: Governance;
  /** The server, for the workspace export (workspaceExport.ts reads its stores). */
  server: HenosisServer;
  root: string;
  /** Whether a person leads a project: an org admin, a team lead or manager, a project lead. */
  leadsProject: (userId: string, projectId: string) => boolean;
  nameOf: (userId: string) => string;
  /** Read the shared documents again right before a change is written (workspaceApi.ts). */
  fresh?: (() => Promise<void>) | undefined;
  log?: ((line: string) => void) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

const NO_WORKSPACE = "That workspace does not exist.";
const STATUS = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const;
export const AUDIT_PAGE = 50;
/**
 * Rows an export reads and sends at a time. Each page is one pass over the trail, so a larger
 * page is fewer passes and more rows in memory while it is sent.
 */
export const AUDIT_EXPORT_PAGE = 10_000;
export const AUDIT_PAGE_MAX = 200;
/** Projects an audit page offers in its filter without being asked, and a page of the lookup. */
export const AUDIT_FACET_PROJECTS = 20;
export const AUDIT_PROJECTS_PAGE_MAX = 200;

/** What a person may read of a workspace's trail: all of it, the projects they lead, or nothing. */
export function auditStanding(
  ctx: Pick<AuditApiContext, "orgs" | "leadsProject">,
  userId: string,
  orgId: string,
): "admin" | "lead" | null {
  const org = ctx.orgs.orgs.orgs.find((o) => o.id === orgId);
  if (!org || !ctx.orgs.canSee(userId, orgId)) return null;
  if (ctx.orgs.isOrgAdmin(userId, orgId)) return "admin";
  // A one-organisation server nobody gave a users.json: whoever runs it is its admin, as the
  // first person in owns a session there.
  if (!ctx.orgs.strict && ctx.orgs.users.size === 0) return "admin";
  const leads = org.teams.some((t) => t.projects.some((p) => ctx.leadsProject(userId, p.id)));
  return leads ? "lead" : null;
}

const download = (name: string, type: string) => ({
  "content-type": type,
  "content-disposition": `attachment; filename="${name}"`,
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
});

/** Write a chunk and wait for the socket when it is full; a reader who left ends the work. */
async function send(res: ServerResponse, chunk: Buffer | string): Promise<void> {
  if (res.destroyed || res.writableEnded) throw new Error("the reader went away");
  if (res.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", gone);
      resolve();
    };
    const gone = () => {
      res.off("drain", done);
      reject(new Error("the reader went away"));
    };
    res.once("drain", done);
    res.once("close", gone);
  });
}

/** Handle the governance routes; false when the URL is not one of them. */
export function handleAuditApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  who: Principal | null,
  ctx: AuditApiContext,
  json: Json,
): boolean {
  const m = url.pathname.match(GOVERNANCE_PATH);
  if (!m) return false;
  const method = req.method ?? "GET";
  const userId = who?.userId ?? url.searchParams.get("user");
  if (!userId) return json(401, { error: "unauthorized: sign in first" });
  // A one-org server in dev mode: where its owner set a shared token, every route here asks for it.
  if (!ctx.auth.acceptsSharedToken(bearerOf(req, url))) return json(401, { error: "unauthorized" });
  const orgId = decodeURIComponent(m[1] as string);
  const part = m[2] ?? null;
  const item = m[3] ? decodeURIComponent(m[3]) : null;
  const exists = () => ctx.orgs.orgs.orgs.some((o) => o.id === orgId);
  // Outside the workspace it does not exist, as far as the answer says.
  if (!exists() || !ctx.orgs.canSee(userId, orgId)) return json(404, { error: NO_WORKSPACE });
  const g = ctx.governance;
  const standing = () => auditStanding(ctx, userId, orgId);
  const fail = (err: unknown): boolean => {
    if (res.headersSent) {
      // A download that fails part way is cut off, never ended as if it were whole.
      res.destroy();
      return true;
    }
    if (err instanceof GovernanceError) return json(STATUS[err.code], { error: err.message });
    if (err instanceof SpendLimitError) return json(429, { error: err.message });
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
  const needAdmin = (what: string) => {
    if (standing() !== "admin")
      throw new GovernanceError("forbidden", `Only an admin of the workspace can ${what}.`);
  };
  /** The body, then the documents as they are now, then the caller's standing again. */
  const bodyAsAdmin = async (what: string): Promise<Record<string, unknown>> => {
    needAdmin(what);
    const body = await readJson(req);
    await ctx.fresh?.();
    if (who?.verified) ctx.orgs.resolve(who);
    if (!exists() || !ctx.orgs.canSee(userId, orgId))
      throw new GovernanceError("not_found", NO_WORKSPACE);
    needAdmin(what);
    return body;
  };
  const reader = () => {
    const s = standing();
    if (!s)
      throw new GovernanceError(
        "forbidden",
        "The audit trail is read by the workspace's admins, and by leads for their own projects.",
      );
    return {
      userId,
      admin: s === "admin",
      leads: (projectId: string) => ctx.leadsProject(userId, projectId),
    };
  };

  /** The projects a reader may read the trail of, as the workspace lists them, by id. */
  const readable = (r: {
    admin: boolean;
    leads: (projectId: string) => boolean;
  }): { id: string; name: string }[] =>
    (ctx.orgs.orgs.orgs.find((o) => o.id === orgId)?.teams ?? [])
      .flatMap((t) => t.projects)
      .filter((p) => r.admin || r.leads(p.id))
      .map((p) => ({ id: p.id, name: p.name }))
      .sort((a, b) => a.id.localeCompare(b.id));

  return run(async () => {
    if (!part) {
      if (method !== "GET") return json(405, { error: "GET" });
      const s = standing();
      return json(200, { standing: s, canAudit: s !== null, canManage: s === "admin" });
    }

    if (part === "audit/projects") {
      if (method !== "GET") return json(405, { error: "GET" });
      const r = reader();
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const all = readable(r);
      const matched = q
        ? all.filter((p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
        : all;
      const int = (k: string, fallback: number, max: number) => {
        const raw = url.searchParams.get(k);
        const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
        return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
      };
      const limit = Math.max(1, int("limit", AUDIT_FACET_PROJECTS, AUDIT_PROJECTS_PAGE_MAX));
      const offset = int("offset", 0, Number.MAX_SAFE_INTEGER);
      return json(200, {
        projects: matched.slice(offset, offset + limit),
        total: all.length,
        matched: matched.length,
        offset,
        next: offset + limit < matched.length ? offset + limit : null,
      });
    }

    if (part === "audit" || part === "audit.csv" || part === "audit.json") {
      if (method !== "GET") return json(405, { error: "GET" });
      const r = reader();
      const q = auditQueryOf(url.searchParams);
      const pageOf = (k: string): number | null => {
        const raw = url.searchParams.get(k);
        const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
        return Number.isInteger(n) && n >= 0 ? n : null;
      };
      if (part !== "audit") {
        // An export is the whole query as a stream, or one page of it when `limit` is given.
        // Either way the trail is walked a page at a time: the rows after the last one sent
        // are asked for again, so what is in memory is one page, whatever the trail's length.
        const exportLimit = pageOf("limit");
        const exportFrom = exportLimit === null ? 0 : (pageOf("offset") ?? 0);
        const want =
          exportLimit === null
            ? Number.POSITIVE_INFINITY
            : Math.min(Math.max(1, exportLimit), 10_000);
        const firstPage = g.queryPage(orgId, r, q, {
          offset: exportFrom,
          limit: Math.min(want, AUDIT_EXPORT_PAGE),
        });
        const matched = firstPage.total;
        const sending = Math.max(0, Math.min(want, matched - exportFrom));
        const paging: Record<string, string> =
          exportLimit === null
            ? {}
            : {
                "x-henosis-total": String(matched),
                "x-henosis-next":
                  exportFrom + sending < matched ? String(exportFrom + sending) : "",
                "access-control-expose-headers": "x-henosis-total, x-henosis-next",
              };
        g.recordAdmin(
          orgId,
          userId,
          "trail exported",
          `Exported ${sending} rows of the audit trail as ${part === "audit.csv" ? "CSV" : "JSON"}`,
        );
        const csv = part === "audit.csv";
        res.writeHead(200, {
          ...download(
            `audit-${orgId}.${csv ? "csv" : "json"}`,
            csv ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
          ),
          ...paging,
        });
        await send(res, csv ? `${AUDIT_CSV_COLUMNS.join(",")}\r\n` : '{"rows":[');
        let sent = 0;
        let rows = firstPage.rows;
        while (rows.length && sent < sending) {
          const chunk = rows.slice(0, sending - sent);
          await send(
            res,
            csv
              ? `${chunk.map(auditCsvLine).join("\r\n")}\r\n`
              : (sent ? "," : "") + chunk.map((row) => JSON.stringify(row)).join(","),
          );
          sent += chunk.length;
          const last = chunk[chunk.length - 1];
          if (!last || sent >= sending) break;
          // The next page: the rows after the last one sent, in the trail's order.
          rows = g.queryPage(orgId, r, q, { limit: AUDIT_EXPORT_PAGE, after: last }).rows;
        }
        res.end(csv ? undefined : "]}\n");
        return true;
      }
      const num = (k: string, fallback: number, max: number) => {
        const raw = url.searchParams.get(k);
        const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
        return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
      };
      const limit = Math.max(1, num("limit", AUDIT_PAGE, AUDIT_PAGE_MAX));
      const offset = num("offset", 0, Number.MAX_SAFE_INTEGER);
      // The page is picked out of the stream of rows; the trail is not held or sorted whole.
      const { rows: page, total } = g.queryPage(orgId, r, q, { offset, limit });
      // What the filters offer. The people are the ones on this page and the one filtered
      // by: a person is found by name (GET /api/workspaces/:org/members?q=), not picked from
      // a list of everyone who ever asked for something. The projects are the first few this
      // reader may read, with the one filtered by and how many there are; past that a
      // project is found by name too (GET .../audit/projects?q=).
      const people = new Map<string, string>();
      for (const row of page) for (const p of row.askedBy) people.set(p.id, p.name);
      if (q.person && !people.has(q.person)) people.set(q.person, ctx.nameOf(q.person));
      const mayRead = readable(r);
      const projects = mayRead.slice(0, AUDIT_FACET_PROJECTS);
      const chosen = q.project ? mayRead.find((p) => p.id === q.project) : undefined;
      if (chosen && !projects.includes(chosen)) projects.push(chosen);
      return json(200, {
        rows: page,
        total,
        offset,
        next: offset + limit < total ? offset + limit : null,
        standing: r.admin ? "admin" : "lead",
        facets: {
          people: [...people]
            .map(([id, name]) => ({ id, name }))
            .sort((a, b) => a.name.localeCompare(b.name)),
          projects,
          projectsTotal: mayRead.length,
          kinds: AUDIT_KINDS,
          actions: AUDIT_ACTIONS,
        },
      });
    }

    if (part === "verify") {
      if (method !== "GET") return json(405, { error: "GET" });
      const r = reader();
      const one = url.searchParams.get("session");
      const single = Boolean(one) && url.searchParams.get("all") !== "1";
      // One session is checked whatever the filters say; "all" checks the sessions of the query.
      const rows = g.query(orgId, r, single ? {} : auditQueryOf(url.searchParams));
      const allowed = new Set<string>();
      for (const row of rows) if (row.sessionId && !row.deleted) allowed.add(row.sessionId);
      if (one && single) {
        const result = allowed.has(one) ? g.verify(orgId, one) : null;
        if (!result) return json(404, { error: "That session does not exist." });
        return json(200, { result });
      }
      const results = [...allowed].sort().flatMap((id) => {
        const v = g.verify(orgId, id);
        return v ? [v] : [];
      });
      return json(200, {
        checked: results.length,
        intact: results.filter((v) => v.ok).length,
        events: results.reduce((n, v) => n + v.events, 0),
        broken: results.filter((v) => !v.ok),
      });
    }

    if (part === "spend") {
      if (method === "PUT") {
        const body = await bodyAsAdmin("set spend limits");
        g.setSpend(orgId, body);
        g.record(orgId, {
          kind: "policy",
          askedBy: [{ id: userId, name: ctx.nameOf(userId) }],
          outcome: "spend limits set",
          note: "Spend limits changed",
        });
        ctx.log?.(`spend: ${userId} set the limits of ${orgId}`);
      } else if (method !== "GET") return json(405, { error: "GET or PUT" });
      // The people are a page: the filter and the place ride on the request, on a change too.
      const int = (k: string): number | undefined => {
        const raw = url.searchParams.get(k);
        const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
        return Number.isInteger(n) && n >= 0 ? n : undefined;
      };
      return json(200, {
        spend: g.spendView(orgId, userId, standing() === "admin", {
          q: url.searchParams.get("q") ?? "",
          limit: int("limit"),
          offset: int("offset"),
        }),
      });
    }

    if (part === "retention") {
      if (method === "PUT") {
        const body = await bodyAsAdmin("set retention");
        const before = g.retention(orgId).days;
        const next = g.setRetention(orgId, body);
        if (before !== next.days)
          g.record(orgId, {
            kind: "policy",
            askedBy: [{ id: userId, name: ctx.nameOf(userId) }],
            outcome: "retention set",
            note:
              next.days === null
                ? "Retention turned off: sessions are kept"
                : `Retention set: sessions are deleted ${next.days} days after their last event`,
          });
        ctx.log?.(`retention: ${userId} set ${orgId} to ${next.days ?? "keep everything"}`);
      } else if (method !== "GET") return json(405, { error: "GET or PUT" });
      return json(200, { retention: g.retentionView(orgId, standing() === "admin") });
    }

    if (part === "hold") {
      const admin = standing() === "admin";
      if (method === "PUT") {
        const body = await bodyAsAdmin("place or lift a legal hold");
        for (const key of Object.keys(body))
          if (key !== "project" && key !== "on" && key !== "reason")
            throw new GovernanceError(
              "invalid",
              `"${key}" is not part of a hold. A request names project (or none for the workspace), on and reason.`,
            );
        if (typeof body.on !== "boolean")
          throw new GovernanceError("invalid", "Say whether the hold is on: true or false.");
        const project = typeof body.project === "string" && body.project ? body.project : null;
        return json(200, { hold: g.setHold(orgId, project, body.on, userId, body.reason) });
      }
      if (method !== "GET") return json(405, { error: "GET or PUT" });
      // Whether a hold exists is the workspace's to know; who placed it and why, its admins'.
      const view = g.holdView(orgId, admin);
      const hide = <T extends { by: string; byName: string; reason: string }>(m: T): T =>
        admin ? m : { ...m, by: "", byName: "", reason: "" };
      return json(200, {
        hold: {
          ...view,
          workspace: view.workspace ? hide(view.workspace) : null,
          projects: view.projects.map((p) => ({ ...p, hold: hide(p.hold) })),
        },
      });
    }

    if (part === "export.zip") {
      if (method !== "GET") return json(405, { error: "GET" });
      needAdmin("export the workspace");
      const at = g.now();
      res.writeHead(
        200,
        download(
          `henosis-${orgId}-${new Date(at).toISOString().slice(0, 10)}.zip`,
          "application/zip",
        ),
      );
      const zip = new ZipWriter((chunk) => send(res, chunk));
      const summary = await writeWorkspaceArchive(zip, {
        server: ctx.server,
        governance: g,
        root: ctx.root,
        orgId,
        userId,
        userName: ctx.nameOf(userId),
        at,
      });
      await zip.end();
      res.end();
      // The export is itself in the trail.
      g.record(orgId, {
        kind: "export",
        at,
        askedBy: [{ id: userId, name: ctx.nameOf(userId) }],
        outcome: "exported",
        note: `Exported the workspace: ${summary.sessions} sessions${
          summary.withheld ? `, ${summary.withheld} private left out` : ""
        }`,
      });
      ctx.log?.(`export: ${userId} exported workspace ${orgId} (${summary.entries} entries)`);
      return true;
    }

    // part === "sessions": POST /sessions/:id/delete
    if (method !== "POST" || !item || m[4] !== "delete")
      return json(405, { error: "POST /sessions/:id/delete" });
    const body = await bodyAsAdmin("delete a session");
    if (body.confirm !== item)
      throw new GovernanceError("invalid", "Type the session's id to delete it.");
    g.deleteSession(orgId, item, { by: userId, reason: "admin" });
    return json(200, { deleted: item });
  });
}

/** The rows of a page as the web reads them. */
export interface AuditPage {
  rows: AuditRow[];
  total: number;
  offset: number;
  next: number | null;
  standing: "admin" | "lead";
}
