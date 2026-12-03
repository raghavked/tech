/**
 * The rail's data: one `GET /api/rail` for every project the person is in, never one request
 * per project. The server answers it from small summaries (packages/server/src/railApi.ts), so
 * it costs the same at 8 projects and at 800.
 *
 * It is read when the rail mounts, every 30 seconds while the tab is on screen, when the tab
 * wakes, when something in the app says the fleet changed (`henosis:fleet`), and once more
 * shortly after a session opens that the last answer did not list (Rail.tsx). A tab nobody is
 * looking at asks nothing.
 *
 * The pure half (`railView`, `railCounts`, `rowOfLine`) decides what a rail of any size shows:
 * the person's own and the live sessions first, grouped by team and project; every other
 * project behind a count, with a filter. Tested in rail.test.ts.
 */
import type { SessionStatus } from "@henosis/kernel";
import { useEffect, useSyncExternalStore } from "react";
import { getJson, type ProjectRef, type SessionRow } from "./api.js";

/** One session as the rail's summary lists it. */
export interface RailLine {
  sessionId: string;
  title: string;
  ownerId: string;
  /** The owner's name where the server knows one. */
  ownerName?: string;
  open: boolean;
  /** Working, waiting on a person, or at rest. A session is live while it is not at rest. */
  phase: "working" | "waiting" | "rested";
  status: string | null;
  turn: number;
  registeredSeq: number;
  crew: string | null;
  private?: boolean;
  /** Approvals a live session waits on. */
  pending?: number;
}

export interface RailProject {
  projectId: string;
  orgId: string;
  teamId: string;
  name: string;
  /** Every session the person may see; then the open ones; then the live ones. */
  sessions: number;
  open: number;
  live: number;
  contentions: number;
  claims: number;
  /** The live sessions and the latest few at rest, newest first. */
  recent: RailLine[];
}

export interface RailSummary {
  projects: RailProject[];
  totals: { sessions: number; open: number; live: number; contentions: number };
}

export interface RailSnapshot {
  userId: string | null;
  summary: RailSummary | null;
  /** The last read failed; `summary` is what the one before it answered. */
  failed: boolean;
  loaded: boolean;
}

const EMPTY: RailSnapshot = { userId: null, summary: null, failed: false, loaded: false };
/** The slow beat while the tab is on screen. */
export const RAIL_EVERY_MS = 30_000;
/** A tab that wakes reads once; a second focus within this long reads nothing. */
const WAKE_MIN_MS = 5_000;
/** A rail that is drawn again this soon after a read (one page handing over to the next) reads nothing. */
const REMOUNT_MIN_MS = 1_000;
/** A burst of changes (a vote, then its notice) is one read. */
const SOON_MS = 400;

let current: RailSnapshot = EMPTY;
let lastJson = "";
let lastAt = 0;
let inFlight = false;
let again = false;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let soon: ReturnType<typeof setTimeout> | null = null;
let interest = 0;

function set(patch: Partial<RailSnapshot>): void {
  current = { ...current, ...patch };
  for (const fn of listeners) fn();
}

function hidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Read the rail now. One read at a time: a call during a read asks for one more after it. */
export function refreshRail(): void {
  const userId = current.userId;
  if (!userId) return;
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = true;
  lastAt = Date.now();
  getJson<RailSummary>(`/api/rail?user=${encodeURIComponent(userId)}`)
    .then((summary) => {
      if (current.userId !== userId) return;
      // The rail is memoised on this snapshot: a new one only when the answer changed.
      const json = JSON.stringify(summary);
      if (current.loaded && !current.failed && json === lastJson) return;
      lastJson = json;
      set({ summary, failed: false, loaded: true });
    })
    .catch(() => {
      if (current.userId !== userId) return;
      // A read that failed keeps what the last one listed, and says so.
      set({ failed: true, loaded: true });
    })
    .finally(() => {
      inFlight = false;
      if (again) {
        again = false;
        refreshRailSoon();
      }
    });
}

/** Read the rail in a moment; calls inside that moment are one read. */
export function refreshRailSoon(ms = SOON_MS): void {
  if (soon) return;
  soon = setTimeout(() => {
    soon = null;
    refreshRail();
  }, ms);
}

const beat = () => {
  if (!hidden()) refreshRail();
};
const wake = () => {
  if (!hidden() && Date.now() - lastAt >= WAKE_MIN_MS) refreshRail();
};
const changed = () => refreshRailSoon();

function start(userId: string): void {
  // The first holder reads; a second component that holds the same person's rail shares the
  // answer, and so does a rail drawn again within a second of the last read.
  const first =
    current.userId !== userId || (timer === null && Date.now() - lastAt >= REMOUNT_MIN_MS);
  if (current.userId !== userId) {
    current = { ...EMPTY, userId };
    lastJson = "";
    for (const fn of listeners) fn();
  }
  if (first) refreshRail();
  if (timer) return;
  timer = setInterval(beat, RAIL_EVERY_MS);
  addEventListener("focus", wake);
  document.addEventListener("visibilitychange", wake);
  addEventListener("henosis:fleet", changed);
}

function stop(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  if (soon) clearTimeout(soon);
  soon = null;
  removeEventListener("focus", wake);
  document.removeEventListener("visibilitychange", wake);
  removeEventListener("henosis:fleet", changed);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** The rail's summary for `userId`, read while any component holds it. */
export function useRailSummary(userId: string | null): RailSnapshot {
  const snap = useSyncExternalStore(
    subscribe,
    () => current,
    () => EMPTY,
  );
  useEffect(() => {
    if (!userId) return;
    interest += 1;
    start(userId);
    return () => {
      interest -= 1;
      if (interest === 0) stop();
    };
  }, [userId]);
  return userId && snap.userId === userId ? snap : EMPTY;
}

/** Test seam: forget the store between tests. */
export function resetRail(): void {
  stop();
  current = EMPTY;
  lastJson = "";
  lastAt = 0;
  interest = 0;
}

// ---- the session on screen ----------------------------------------------------------------
// The session page knows more of its session than a summary line does (who is here, who
// drives, what it spends): it hands that row to the rail, which draws that one card from it.

let openRow: { projectId: string; row: SessionRow } | null = null;
const openListeners = new Set<() => void>();

export function publishOpenSession(next: { projectId: string; row: SessionRow } | null): void {
  if (openRow === next) return;
  openRow = next;
  for (const fn of openListeners) fn();
}

export function useOpenSession(): { projectId: string; row: SessionRow } | null {
  return useSyncExternalStore(
    (fn) => {
      openListeners.add(fn);
      return () => openListeners.delete(fn);
    },
    () => openRow,
    () => null,
  );
}

// ---- the pure parts ------------------------------------------------------------------------

/**
 * A summary line as the row a card and the palette read. It has no report and no presence:
 * `phase` and `turn` say what the card's second line can (ui.tsx `doingOf`).
 */
export function rowOfLine(line: RailLine): SessionRow {
  return {
    sessionId: line.sessionId,
    title: line.title,
    ownerId: line.ownerId,
    open: line.open,
    registeredSeq: line.registeredSeq,
    crew: line.crew,
    briefs: [],
    report: null,
    live: line.phase === "rested" ? null : ((line.status as SessionStatus | null) ?? null),
    people: line.ownerName
      ? [{ id: line.ownerId, name: line.ownerName, role: "owner", online: false, driving: false }]
      : [],
    phase: line.phase,
    turn: line.turn,
    ...(line.pending ? { pending: line.pending } : {}),
    ...(line.private ? { private: true } : {}),
  } as SessionRow;
}

/**
 * The two figures the rail and the home page say, one definition each:
 * `working` is the sessions with a turn under way now (the server's live count less the ones
 * that wait on a person); `waiting` is the live ones that wait on a person, whoever it is.
 * What waits on the reader comes from the glance (`needsYou`), not from here.
 */
export function railCounts(summary: RailSummary | null): {
  working: number;
  waiting: number;
  live: number;
  open: number;
  projects: number;
} {
  if (!summary) return { working: 0, waiting: 0, live: 0, open: 0, projects: 0 };
  let waiting = 0;
  for (const p of summary.projects)
    for (const l of p.recent) if (l.open && l.phase === "waiting") waiting += 1;
  const live = summary.totals.live;
  waiting = Math.min(waiting, live);
  return {
    working: live - waiting,
    waiting,
    live,
    open: summary.totals.open,
    projects: summary.projects.length,
  };
}

/** A screen of projects: up to this many, the rail lists every one of them. */
export const RAIL_OPEN_PROJECTS = 24;
/** Past a screen: how many projects with something of the reader's or something live are drawn. */
export const RAIL_BUSY_PROJECTS = 12;
/** How many cards one project shows before "N more" leads to its page. */
export const RAIL_CARDS = 5;
/** How many folded projects one page of the unfolded list shows. */
export const RAIL_FOLD_PAGE = 30;

export interface RailBlock {
  project: RailProject;
  cards: RailLine[];
  /** Open sessions of the project the block does not show: they are on the project's page. */
  more: number;
}

export interface RailTeam {
  id: string;
  name: string;
  orgId: string;
  orgName: string;
  blocks: RailBlock[];
}

export interface RailView {
  /** The projects drawn in full, grouped by team, the reader's own first. */
  teams: RailTeam[];
  /** Every other project, in the order the server listed them. */
  folded: RailProject[];
  /** Cards on the rail, for the empty state. */
  shown: number;
}

const PHASE_ORDER = { waiting: 0, working: 1, rested: 2 } as const;

/**
 * What the rail shows of a summary.
 *
 * A small workspace (up to `RAIL_OPEN_PROJECTS` projects, a screen of them) lists every project
 * with its latest sessions, as the rail always did. A larger one draws only the projects that
 * have something of the reader's or something live, or the one the page is in, the reader's
 * own first and at most `RAIL_BUSY_PROJECTS` of them, and folds the rest behind a count. A
 * project shows at most `RAIL_CARDS` cards: what waits, then what works, then what rests, the
 * reader's own first within each.
 *
 * `match` is the rail's search: with a needle, a project is listed when it or one of its
 * sessions matches; past a screen of matches the rest are listed by name only.
 */
export function railView(
  summary: RailSummary | null,
  refs: ProjectRef[],
  opts: {
    me: string | null;
    activeProject?: string | null;
    activeSession?: string | null;
    needle?: string;
    match?: (line: RailLine, project: RailProject) => boolean;
  },
): RailView {
  const refOf = new Map(refs.map((r) => [r.projectId, r]));
  // Before the first answer the projects are known from /api/me: listed, with no cards.
  const projects: RailProject[] =
    summary?.projects ??
    refs.map((r) => ({
      projectId: r.projectId,
      orgId: r.orgId,
      teamId: r.teamId,
      name: r.name,
      sessions: 0,
      open: 0,
      live: 0,
      contentions: 0,
      claims: 0,
      recent: [],
    }));
  const needle = (opts.needle ?? "").trim().toLowerCase();
  const small = projects.length <= RAIL_OPEN_PROJECTS;
  const mineOf = (l: RailLine) => l.ownerId === opts.me;
  const scored: { block: RailBlock; rank: number; at: number }[] = [];
  const folded: RailProject[] = [];
  projects.forEach((p, at) => {
    const open = p.recent.filter((l) => l.open);
    const here = p.projectId === opts.activeProject;
    let lines: RailLine[];
    if (needle) {
      const named = p.name.toLowerCase().includes(needle) || p.projectId.includes(needle);
      lines = open.filter((l) => opts.match?.(l, p) ?? false);
      if (!named && lines.length === 0) return;
    } else {
      const first = open.filter(
        (l) => l.phase !== "rested" || mineOf(l) || l.sessionId === opts.activeSession,
      );
      // A small workspace also lists what rests, so a team of five sees all its sessions.
      lines = small ? open : first;
      if (!small && first.length === 0 && !here) {
        folded.push(p);
        return;
      }
    }
    const ordered = [...lines].sort(
      (a, b) =>
        PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase] ||
        Number(mineOf(b)) - Number(mineOf(a)) ||
        b.registeredSeq - a.registeredSeq,
    );
    let cards = ordered.slice(0, RAIL_CARDS);
    // The session on screen is always on the rail, whatever else its project holds.
    const active = ordered.find((l) => l.sessionId === opts.activeSession);
    if (active && !cards.includes(active)) cards = [...cards.slice(0, RAIL_CARDS - 1), active];
    const rank = here
      ? 0
      : lines.some((l) => mineOf(l) && l.phase !== "rested")
        ? 1
        : lines.some(mineOf)
          ? 2
          : lines.some((l) => l.phase === "waiting")
            ? 3
            : lines.length > 0
              ? 4
              : 5;
    scored.push({
      block: { project: p, cards, more: Math.max(0, p.open - cards.length) },
      rank,
      at,
    });
  });
  // A large workspace where everything is live still draws a screen of projects, not all of them.
  let kept = scored;
  if (!small && scored.length > RAIL_BUSY_PROJECTS) {
    const byRank = [...scored].sort((a, b) => a.rank - b.rank || a.at - b.at);
    const keep = new Set(byRank.slice(0, RAIL_BUSY_PROJECTS));
    kept = scored.filter((s) => keep.has(s));
    const dropped = new Set(scored.filter((s) => !keep.has(s)).map((s) => s.block.project));
    // Folded projects stay in the server's order, wherever they came from.
    const all = new Set([...folded, ...dropped]);
    folded.length = 0;
    for (const p of projects) if (all.has(p)) folded.push(p);
  }
  const teams = new Map<string, RailTeam & { rank: number; at: number }>();
  for (const s of kept) {
    const p = s.block.project;
    const ref = refOf.get(p.projectId);
    const t = teams.get(p.teamId) ?? {
      id: p.teamId,
      name: ref?.teamName ?? p.teamId,
      orgId: p.orgId,
      orgName: ref?.orgName ?? p.orgId,
      blocks: [],
      rank: s.rank,
      at: s.at,
    };
    t.blocks.push(s.block);
    t.rank = Math.min(t.rank, s.rank);
    teams.set(p.teamId, t);
  }
  // A small workspace keeps the order the server gave; a large one puts the reader's teams first.
  const list = [...teams.values()];
  if (!small) list.sort((a, b) => a.rank - b.rank || a.at - b.at);
  return {
    teams: list.map((t) => ({
      id: t.id,
      name: t.name,
      orgId: t.orgId,
      orgName: t.orgName,
      blocks: t.blocks,
    })),
    folded,
    shown: kept.reduce((n, s) => n + s.block.cards.length, 0),
  };
}

/** The folded projects a filter keeps, by name or id. */
export function filterFolded(folded: RailProject[], q: string): RailProject[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return folded;
  return folded.filter(
    (p) => p.name.toLowerCase().includes(needle) || p.projectId.toLowerCase().includes(needle),
  );
}
