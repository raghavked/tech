/**
 * Lists that stay small: the rail's summary, a project's sessions by page, one session's row,
 * and the ledger's events by page.
 *
 *   GET /api/rail?user=<id>                                   -> RailSummary
 *   GET /api/projects/:p/sessions?limit=&before=&phase=live   -> SessionPage (an array without `limit`)
 *   GET /api/projects/:p/sessions/:s/row                      -> SessionRow, with its briefs
 *   GET /api/projects/:p/events?before=<seq>&limit=           -> { events, prev }
 *
 * `/api/rail` is answered from the project summaries (summaries.ts): it opens no project and
 * reads no log, whatever the size of the workspace. It lists, for every project the person is
 * in, how many sessions it has, how many are open and how many are live, and the rows a rail
 * shows first: the live sessions and the latest few at rest. The rest of a project's sessions
 * are read by page.
 *
 * A row is small: it never carries the text of the briefs a session was given. That text is
 * read with the one row, when the session is opened.
 *
 * Tenancy: `/api/rail` answers for the person who asks and lists only the projects identity
 * gives them, so on a server of workspaces it holds nothing of a workspace they are not in.
 * The routes under `/api/projects/:p` are refused to an outsider before they reach this module
 * (server.ts `orgOfRoute`). A private session is listed only for the people on its list.
 */
import { type ProjectState, phaseOf, type SessionPhase, type SessionSummary } from "@henosis/fleet";
import { KernelError } from "@henosis/kernel";
import type { Role } from "@henosis/protocol";
import type { Sight } from "./privacy.js";
import type { ProjectHost } from "./projectHost.js";
import type { ProjectSummary, SessionLine } from "./summaries.js";

/** The most rows one page of sessions carries, and how many when `limit` names no number. */
export const MAX_SESSION_PAGE = 500;
export const DEFAULT_SESSION_PAGE = 50;
/** The most ledger events one page carries. */
export const MAX_EVENT_PAGE = 1000;

/** One session in a list. */
export interface SessionRow extends Omit<SessionSummary, "briefs"> {
  /** Empty in a list; the session's briefs in the answer of `.../sessions/:s/row`. */
  briefs: SessionSummary["briefs"];
  /** Working, waiting on a person, or at rest. A session is live while it is not at rest. */
  phase: SessionPhase;
  /** The kernel's status while the session is hosted; null for one at rest (read `report`). */
  live: string | null;
  people: { id: string; name: string; role: Role; online: boolean; driving: boolean }[];
  private?: true;
  hidden?: boolean;
}

/** A page of a project's sessions, oldest first. */
export interface SessionPage {
  rows: SessionRow[];
  /** Sessions the person may see here, whatever the page: all of them, the open, the live. */
  total: number;
  open: number;
  live: number;
  /** `before` for the page of older sessions, or null when this page starts at the first. */
  prev: number | null;
}

export interface RailProject {
  projectId: string;
  orgId: string;
  teamId: string;
  name: string;
  /** Every session of the project the person may see; then the open ones; then the live ones. */
  sessions: number;
  open: number;
  live: number;
  /** Contentions nobody resolved yet, and claims held right now. */
  contentions: number;
  claims: number;
  /**
   * The live sessions and the latest few at rest, newest first. `ownerName` is the owner as
   * the server knows them (absent when it knows only the id); `pending` counts the approvals
   * a live session waits on.
   */
  recent: (SessionLine & { private?: true; ownerName?: string; pending?: number })[];
}

export interface RailSummary {
  projects: RailProject[];
  totals: { sessions: number; open: number; live: number; contentions: number };
}

export interface RailApiSource {
  /** The projects a person's rail lists (identity's; on a one-org server also the open ones). */
  projectIds: (userId: string) => string[];
  summaryOf: (projectId: string) => ProjectSummary | null;
  project: (projectId: string) => ProjectHost;
  ref: (projectId: string) => { orgId: string; teamId: string; name: string } | null;
  sight: (userId: string | null, sessionId: string) => Sight;
  isPrivate: (sessionId: string) => boolean;
  /** A person's name where the server knows one: a rail names owners, it does not list ids. */
  nameOf?: (userId: string) => string | null;
}

function rowOf(
  p: ProjectHost,
  st: ProjectState,
  s: SessionSummary,
  see: (sessionId: string) => Sight,
  isPrivate: (sessionId: string) => boolean,
  withBriefs: boolean,
): SessionRow {
  const whole = see(s.sessionId) === "all";
  // A look at a list is not a visit: the host is read without being marked as touched.
  const h = whole ? p.hosts.peek(s.sessionId) : undefined;
  const live = h?.session.state() ?? null;
  const owner = st.members[s.ownerId];
  const working = s.open && whole && p.isLive(s.sessionId);
  const phase: SessionPhase = !working || !live ? "rested" : phaseOf(live);
  return {
    ...s,
    briefs: withBriefs ? s.briefs : [],
    // A private session says so on its row; a lead off its list reads no more.
    ...(isPrivate(s.sessionId) ? { private: true as const, hidden: !whole } : {}),
    // Live, with a turn about to start: at work.
    phase: working && phase === "rested" ? "working" : phase,
    live: live?.status ?? null,
    people: h
      ? h.presence().map((e) => ({
          id: e.actor.id,
          name: e.actor.name,
          role: e.role,
          online: e.online,
          driving: live?.driver === e.actor.id,
        }))
      : // A session at rest is not hosted: its row names its owner, as the ledger knows them.
        whole && owner
        ? [{ id: owner.userId, name: owner.name, role: "owner", online: false, driving: false }]
        : [],
  };
}

/**
 * A project's sessions as one person may read them. Without `limit`: every row, as the route
 * always answered. With one: the page of `limit` sessions made before `before` (a row's
 * `registeredSeq`; the newest when absent), and the counts. `phase=live` keeps the live ones.
 */
export function sessionList(
  p: ProjectHost,
  viewer: string | null,
  see: (sessionId: string) => Sight,
  isPrivate: (sessionId: string) => boolean,
  opts: { limit?: string | null; before?: string | null; phase?: string | null } = {},
): SessionRow[] | SessionPage {
  const st = p.stateFor(viewer);
  const all = Object.values(st.sessions).sort((a, b) => a.registeredSeq - b.registeredSeq);
  const liveOnly = opts.phase === "live";
  if (!opts.limit && !liveOnly && !opts.before)
    return all.map((s) => rowOf(p, st, s, see, isPrivate, false));
  const isLive = (s: SessionSummary) =>
    s.open && see(s.sessionId) === "all" && p.isLive(s.sessionId);
  const limit = Math.max(1, Math.min(MAX_SESSION_PAGE, Number(opts.limit) || DEFAULT_SESSION_PAGE));
  const before = opts.before ? Number(opts.before) : Number.POSITIVE_INFINITY;
  const pool = (liveOnly ? all.filter(isLive) : all).filter((s) => s.registeredSeq < before);
  const page = pool.slice(-limit);
  return {
    rows: page.map((s) => rowOf(p, st, s, see, isPrivate, false)),
    total: all.length,
    open: all.filter((s) => s.open).length,
    live: all.filter(isLive).length,
    prev: pool.length > page.length ? (page[0]?.registeredSeq ?? null) : null,
  };
}

function railOf(src: RailApiSource, userId: string): RailSummary {
  const projects: RailProject[] = [];
  const totals = { sessions: 0, open: 0, live: 0, contentions: 0 };
  for (const projectId of src.projectIds(userId)) {
    const ref = src.ref(projectId);
    if (!ref) continue;
    const s = src.summaryOf(projectId);
    const reads = (sessionId: string) => src.sight(userId, sessionId) === "all";
    const hidden = (s?.privateOpen ?? []).filter((id) => !reads(id));
    const row: RailProject = {
      projectId,
      orgId: ref.orgId,
      teamId: ref.teamId,
      name: ref.name,
      sessions: (s?.sessions ?? 0) - hidden.length,
      open: (s?.open ?? 0) - hidden.length,
      live: Object.keys(s?.cards ?? {}).filter((id) => reads(id)).length,
      contentions: s?.contentions ?? 0,
      claims: s?.claims ?? 0,
      recent: (s?.recent ?? [])
        .filter((l) => reads(l.sessionId))
        .map((l) => {
          // A live session's card already names its owner and holds what it waits on.
          const card = s?.cards[l.sessionId];
          const ownerName = card?.ownerName ?? src.nameOf?.(l.ownerId) ?? null;
          const pending = card
            ? Object.values(card.state.approvals).filter((a) => a.status === "pending").length
            : 0;
          return {
            ...l,
            ...(ownerName ? { ownerName } : {}),
            ...(pending > 0 ? { pending } : {}),
            ...(src.isPrivate(l.sessionId) ? { private: true as const } : {}),
          };
        }),
    };
    projects.push(row);
    totals.sessions += row.sessions;
    totals.open += row.open;
    totals.live += row.live;
    totals.contentions += row.contentions;
  }
  return { projects, totals };
}

const ROW = /^\/api\/projects\/([^/]+)\/sessions\/([^/]+)\/row$/;
const EVENTS = /^\/api\/projects\/([^/]+)\/events$/;

/** Handle a rail route; returns false when `url` is not one. */
export function handleRailApi(
  url: URL,
  src: RailApiSource,
  json: (code: number, body: unknown) => boolean,
): boolean {
  const viewer = url.searchParams.get("user");
  if (url.pathname === "/api/rail") return json(200, railOf(src, viewer ?? ""));
  const row = url.pathname.match(ROW);
  if (row) {
    const sessionId = decodeURIComponent(row[2] as string);
    // A session a person may not read whole is no session at all here.
    if (src.sight(viewer, sessionId) !== "all")
      throw new KernelError("not_found", `unknown session ${sessionId}`);
    const p = src.project(decodeURIComponent(row[1] as string));
    const st = p.stateFor(viewer);
    const s = st.sessions[sessionId];
    if (!s) throw new KernelError("not_found", `unknown session ${sessionId}`);
    return json(
      200,
      rowOf(p, st, s, (id) => src.sight(viewer, id), src.isPrivate, true),
    );
  }
  const events = url.pathname.match(EVENTS);
  if (events) {
    const p = src.project(decodeURIComponent(events[1] as string));
    const before = url.searchParams.get("before");
    const limit = Math.max(
      1,
      Math.min(MAX_EVENT_PAGE, Number(url.searchParams.get("limit")) || 200),
    );
    return json(200, p.eventsPage(viewer, before === null ? undefined : Number(before), limit));
  }
  return false;
}
