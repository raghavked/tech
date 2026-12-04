/**
 * Project summaries: what the glance, the rail and a list of projects are answered from, so
 * that none of them opens a project or reads a session log.
 *
 * A summary is small. It counts a project's sessions and keeps one card for each session that
 * is live (working, or waiting on a person: `phaseOf` in @henosis/fleet): the part of its state
 * the glance reads. A session at rest is counted and not listed.
 *
 * A project that is open keeps its own summary current as events arrive (`ProjectHost.summary`).
 * The server keeps the last one of every project in the store, one document per workspace
 * (`rail.<org>`), so after a restart the first page is answered from the documents and a project
 * is folded only when someone opens it. A project that has no summary yet (a store written
 * before they were kept) gets one from a single pass over its ledger (`summariseStored`).
 */
import { createHash } from "node:crypto";
import {
  type ProjectEvent,
  type ProjectState,
  phaseOf,
  type SerializedLedger,
  type SessionPhase,
  type SessionStatusReport,
} from "@henosis/fleet";
import { fold, type SerializedLog, type SessionState } from "@henosis/kernel";
import { MAIN_BRANCH, usageTotal } from "@henosis/protocol";
import type { LiveStore } from "./store/index.js";

/** What the glance reads of a session: who may vote, what waits, and for whom. */
export type GlanceState = Pick<
  SessionState,
  "title" | "ownerId" | "status" | "policy" | "participants" | "driver" | "approvals" | "handoffs"
>;

/** One live session, as a summary keeps it. */
export interface SessionCard {
  sessionId: string;
  phase: Exclude<SessionPhase, "rested">;
  /** The owner's name as the project knows it, for the gate's "whose session". */
  ownerName: string | null;
  /** The ledger seq the session was registered at: cards are read in this order. */
  registeredSeq: number;
  /** The turn it is on. */
  turn: number;
  /** The session's state, cut down to what the glance reads; only what is still pending. */
  state: GlanceState;
}

/** One row of a list of sessions: small, and the same shape wherever a list is sent. */
export interface SessionLine {
  sessionId: string;
  title: string;
  ownerId: string;
  /** False once the session was closed or deleted. */
  open: boolean;
  /** Working, waiting on a person, or at rest. A session is live while it is not at rest. */
  phase: SessionPhase;
  /** The kernel's status (`running`, `awaiting_approval`, ...), or null when never reported. */
  status: string | null;
  turn: number;
  /** The order sessions were made in; a list's cursor. */
  registeredSeq: number;
  crew: string | null;
  /** What it is on, in one line: its goal, else its last summary. Absent in older summaries. */
  doing?: string | null;
  /** Tokens it has spent so far. Absent in older summaries. */
  tokens?: number;
}

export interface ProjectSummary {
  v: 1;
  projectId: string;
  /** The ledger seq this was taken at. */
  seq: number;
  /** Every session ever registered here. */
  sessions: number;
  /** Sessions that were not closed or deleted. */
  open: number;
  /** Open sessions that are working or waiting on a person: `cards` has one each. */
  live: number;
  /** Contentions nobody resolved yet. */
  contentions: number;
  /** Claims held right now. */
  claims: number;
  cards: Record<string, SessionCard>;
  /** Open private sessions, so a count can leave out the ones a person may not read. */
  privateOpen: string[];
  /** What a list opens with: the live sessions, then the latest few at rest. */
  recent: SessionLine[];
}

/** How many sessions at rest a summary lists beside the live ones. */
export const RECENT_RESTED = 8;

/** What a summary needs of a ledger, from a folded state or from one pass over its events. */
export interface LedgerFacts {
  projectId: string;
  seq: number;
  sessions: {
    sessionId: string;
    title: string;
    ownerId: string;
    open: boolean;
    registeredSeq: number;
    crew: string | null;
    report: SessionStatusReport | null;
  }[];
  memberName: (userId: string) => string | undefined;
  contentions: number;
  claims: number;
}

export function factsOfState(pst: ProjectState): LedgerFacts {
  return {
    projectId: pst.projectId,
    seq: pst.seq,
    sessions: Object.values(pst.sessions),
    memberName: (id) => pst.members[id]?.name,
    contentions: Object.values(pst.contentions).filter((c) => !c.resolved).length,
    claims: Object.values(pst.claims).filter((c) => c.status === "active").length,
  };
}

/**
 * The same facts from the ledger's events in one pass, without folding the whole state: only
 * the handful of event kinds a summary reads. A session that was closed lets go of its claims,
 * as the reducer has it.
 */
export function factsOfEvents(events: readonly ProjectEvent[]): LedgerFacts {
  let projectId = "";
  let seq = -1;
  const sessions = new Map<string, LedgerFacts["sessions"][number]>();
  const members = new Map<string, string>();
  const openContentions = new Set<string>();
  const claims = new Map<string, { sessionId: string; status: string }>();
  for (const e of events) {
    seq = e.seq;
    switch (e.kind) {
      case "project.created":
        projectId = e.payload.projectId;
        break;
      case "project.member.joined":
        members.set(e.payload.userId, e.payload.name);
        break;
      case "session.registered":
        sessions.set(e.payload.sessionId, {
          sessionId: e.payload.sessionId,
          title: e.payload.title,
          ownerId: e.payload.ownerId,
          open: true,
          registeredSeq: e.seq,
          crew: null,
          report: null,
        });
        break;
      case "session.crewed": {
        const s = sessions.get(e.payload.sessionId);
        if (s) s.crew = e.payload.crew;
        break;
      }
      case "session.status.reported": {
        const s = sessions.get(e.payload.sessionId);
        if (s) s.report = e.payload;
        break;
      }
      case "session.closed": {
        const s = sessions.get(e.payload.sessionId);
        if (s) s.open = false;
        for (const c of claims.values())
          if (c.sessionId === e.payload.sessionId && c.status === "active") c.status = "released";
        break;
      }
      case "claim.requested":
        claims.set(e.payload.claimId, { sessionId: e.payload.sessionId, status: "pending" });
        break;
      case "claim.granted": {
        const c = claims.get(e.payload.claimId);
        if (c?.status === "pending") c.status = "active";
        break;
      }
      case "claim.denied": {
        const c = claims.get(e.payload.claimId);
        if (c?.status === "pending") c.status = "denied";
        break;
      }
      case "claim.released":
      case "claim.expired": {
        const c = claims.get(e.payload.claimId);
        if (c?.status === "active") c.status = "released";
        break;
      }
      case "fleet.contention.opened":
        openContentions.add(e.payload.contentionId);
        break;
      case "fleet.contention.resolved":
        openContentions.delete(e.payload.contentionId);
        break;
      default:
        break;
    }
  }
  return {
    projectId,
    seq,
    sessions: [...sessions.values()],
    memberName: (id) => members.get(id),
    contentions: openContentions.size,
    claims: [...claims.values()].filter((c) => c.status === "active").length,
  };
}

/**
 * Whether the ledger alone says a session is at rest: it reported idle with nothing pending,
 * no plan waiting, and a last turn that finished. Anything less certain is looked at.
 */
export function restedByReport(report: SessionStatusReport | null): boolean {
  if (!report) return false;
  if (report.status !== "idle" || report.pendingApprovals > 0) return false;
  if (report.plan && (report.plan.status === "proposed" || report.plan.status === "revise"))
    return false;
  return report.summary.startsWith("DONE");
}

/** A session's goal as text, whatever shape its intent keeps it in. */
function goalOf(st: SessionState | null): string | null {
  const goal: unknown = st?.intent.goal;
  if (typeof goal === "string") return goal || null;
  if (goal && typeof goal === "object" && "text" in goal && typeof goal.text === "string")
    return goal.text || null;
  return null;
}

/** The first line of a goal or a summary as it was written, cut to what a list keeps. */
function oneLine(text: string | null): string | null {
  const line = text?.split("\n")[0]?.trim();
  return line ? line.slice(0, 240) : null;
}

function glanceStateOf(st: SessionState): GlanceState {
  // A copy: the session's own state is changed in place as events land, and a summary that
  // was kept must go on saying what it said.
  return structuredClone({
    title: st.title,
    ownerId: st.ownerId,
    status: st.status,
    policy: st.policy,
    participants: st.participants,
    driver: st.driver,
    approvals: Object.fromEntries(
      Object.entries(st.approvals).filter(([, a]) => a.status === "pending"),
    ),
    handoffs: Object.fromEntries(
      Object.entries(st.handoffs).filter(([, h]) => h.status === "pending"),
    ),
  });
}

/**
 * The summary of a project. `stateOf` gives a session's state on the main branch, or null for
 * one known to be at rest (a project that is open hosts every live session, so a session it
 * does not host is at rest). The one definition of every count the glance and the lists show.
 */
export function summarise(
  facts: LedgerFacts,
  stateOf: (sessionId: string) => SessionState | null,
  isPrivate: (sessionId: string) => boolean = () => false,
): ProjectSummary {
  const cards: Record<string, SessionCard> = {};
  const privateOpen: string[] = [];
  const lines: SessionLine[] = [];
  let open = 0;
  const ordered = [...facts.sessions].sort((a, b) => a.registeredSeq - b.registeredSeq);
  for (const s of ordered) {
    const st = s.open ? stateOf(s.sessionId) : null;
    const phase: SessionPhase = st ? phaseOf(st) : "rested";
    lines.push({
      sessionId: s.sessionId,
      title: st?.title || s.title,
      ownerId: st?.ownerId ?? s.ownerId,
      open: s.open,
      phase,
      status: st?.status ?? s.report?.status ?? null,
      turn: st?.turn ?? s.report?.turn ?? 0,
      registeredSeq: s.registeredSeq,
      crew: s.crew,
      doing: oneLine(goalOf(st) ?? s.report?.goal ?? s.report?.summary ?? null),
      tokens: usageTotal(st?.usage ?? s.report?.usage),
    });
    if (!s.open) continue;
    open += 1;
    if (isPrivate(s.sessionId)) privateOpen.push(s.sessionId);
    if (st && phase !== "rested")
      cards[s.sessionId] = {
        sessionId: s.sessionId,
        phase,
        ownerName: st.ownerId ? (facts.memberName(st.ownerId) ?? null) : null,
        registeredSeq: s.registeredSeq,
        turn: st.turn,
        state: glanceStateOf(st),
      };
  }
  const live = lines.filter((l) => l.open && l.phase !== "rested");
  const rested = lines.filter((l) => l.open && l.phase === "rested").slice(-RECENT_RESTED);
  return {
    v: 1,
    projectId: facts.projectId,
    seq: facts.seq,
    sessions: facts.sessions.length,
    open,
    live: live.length,
    contentions: facts.contentions,
    claims: facts.claims,
    cards,
    privateOpen,
    recent: [...live, ...rested].sort((a, b) => b.registeredSeq - a.registeredSeq),
  };
}

/** A session's state on the main branch, read from the store without hosting it; null when it has no log. */
export function storedState(store: LiveStore, sessionId: string): SessionState | null {
  try {
    const log = store.readLog("session", sessionId) as SerializedLog | null;
    const events = log?.events[MAIN_BRANCH];
    return events?.length ? fold(events) : null;
  } catch {
    return null;
  }
}

/**
 * A project's summary from the store alone: one pass over its ledger, and the log of each
 * session the ledger does not already say is at rest. Null when the store has no ledger of it
 * (a project nobody opened yet has nothing to count).
 */
export function summariseStored(
  store: LiveStore,
  projectId: string,
  isPrivate?: (sessionId: string) => boolean,
): ProjectSummary | null {
  let ledger: SerializedLedger | null;
  try {
    ledger = store.readLog("ledger", projectId) as SerializedLedger | null;
  } catch {
    return null;
  }
  const events = ledger?.events[MAIN_BRANCH];
  if (!events?.length) return null;
  const facts = factsOfEvents(events);
  const reports = new Map(facts.sessions.map((s) => [s.sessionId, s.report]));
  return summarise(
    { ...facts, projectId: facts.projectId || projectId },
    (id) => (restedByReport(reports.get(id) ?? null) ? null : storedState(store, id)),
    isPrivate,
  );
}

/** How long the summaries of a workspace wait before they are written, so a burst is one write. */
const FLUSH_MS = 1000;

const DOC_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** The document a workspace's summaries are kept in. */
export function summaryDoc(orgId: string): string {
  const name = `rail.${orgId}`;
  return DOC_NAME.test(name)
    ? name
    : `rail.${createHash("sha256").update(orgId).digest("hex").slice(0, 40)}`;
}

interface SummaryDoc {
  v: 1;
  projects: Record<string, ProjectSummary>;
}

/**
 * The summaries of every project, kept in the store one document per workspace. A workspace's
 * document is read the first time one of its projects is asked for and written, at most once a
 * second, after one of them changed.
 */
export class Summaries {
  private readonly orgs = new Map<string, Map<string, ProjectSummary>>();
  private readonly dirty = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: LiveStore,
    private readonly orgOf: (projectId: string) => string | null,
  ) {}

  private org(orgId: string): Map<string, ProjectSummary> {
    let known = this.orgs.get(orgId);
    if (known) return known;
    known = new Map();
    this.orgs.set(orgId, known);
    try {
      const doc = this.store.readDoc(summaryDoc(orgId)) as SummaryDoc | null;
      if (doc?.v === 1 && doc.projects)
        for (const [id, s] of Object.entries(doc.projects)) if (s?.v === 1) known.set(id, s);
    } catch {
      // A document that cannot be read is no summary: each project is summarised again.
    }
    return known;
  }

  get(projectId: string): ProjectSummary | null {
    const orgId = this.orgOf(projectId);
    return orgId ? (this.org(orgId).get(projectId) ?? null) : null;
  }

  /** Keep a project's summary; nothing is written when it says what the kept one says. */
  set(summary: ProjectSummary): void {
    const orgId = this.orgOf(summary.projectId);
    if (!orgId) return;
    const known = this.org(orgId);
    const was = known.get(summary.projectId);
    if (was && was.seq === summary.seq && JSON.stringify(was) === JSON.stringify(summary)) return;
    known.set(summary.projectId, summary);
    this.touch(orgId);
  }

  /** A project that is gone (deleted with its workspace) is forgotten. */
  drop(projectId: string): void {
    const orgId = this.orgOf(projectId);
    if (orgId && this.org(orgId).delete(projectId)) this.touch(orgId);
  }

  private touch(orgId: string): void {
    this.dirty.add(orgId);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, FLUSH_MS);
    this.timer.unref();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const orgId of this.dirty) {
      const known = this.orgs.get(orgId);
      if (!known) continue;
      const doc: SummaryDoc = { v: 1, projects: Object.fromEntries(known) };
      this.store.writeDoc(summaryDoc(orgId), doc);
    }
    this.dirty.clear();
  }
}
