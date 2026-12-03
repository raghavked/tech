/**
 * Private sessions (docs/07_security_and_compliance.md, "Private sessions"). A session is open
 * to its project's people unless its owner made it private; then only the owner and the people
 * it was shared with by name may find it, open it or read anything of it. A lead of the project
 * learns that it exists and what it spends (the spend is the workspace's money), never its
 * title or its contents.
 *
 * The list lives in the store document `privacy`, by session id. It is consulted at every place
 * a session leaves the server; the pure functions below are the redactions those places share:
 * the project ledger as one person may read it (events and folded state) and the usage report.
 */
import type { ProjectEvent, ProjectState } from "@henosis/fleet";
import type { UsageReport } from "@henosis/protocol";
import type { LiveStore } from "./store/index.js";

export const PRIVACY_DOC = "privacy";
/** What a lead reads in place of a private session's title. */
export const PRIVATE_TITLE = "Private session";
/** How many people one private session may be shared with. */
export const MAX_SESSION_SHARED_WITH = 50;

export interface PrivateRecord {
  projectId: string;
  /** Who made it private: the session's owner. */
  ownerId: string;
  /** The people it was shared with, by user id. */
  shared: string[];
  at: number;
  /** An admin took it over from a person who left the workspace: who that was, and when. */
  takenFrom?: { userId: string; at: number } | undefined;
}

/** How much of a session a person may read: all of it, that it exists and what it spends, or nothing. */
export type Sight = "all" | "spend" | "none";
export type See = (sessionId: string) => Sight;

interface PrivacyFile {
  sessions: Record<string, PrivateRecord>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class SessionPrivacy {
  private file: PrivacyFile = { sessions: {} };

  constructor(private readonly store: LiveStore) {
    this.reload();
  }

  /** Read the list again (another process of a shared store changed it). */
  reload(): void {
    const sessions: Record<string, PrivateRecord> = {};
    try {
      const doc = this.store.readDoc(PRIVACY_DOC);
      const raw = isRecord(doc) && isRecord(doc.sessions) ? doc.sessions : {};
      for (const [id, r] of Object.entries(raw)) {
        if (!isRecord(r) || typeof r.ownerId !== "string" || typeof r.projectId !== "string")
          continue;
        sessions[id] = {
          projectId: r.projectId,
          ownerId: r.ownerId,
          shared: Array.isArray(r.shared)
            ? r.shared.filter((x): x is string => typeof x === "string")
            : [],
          at: typeof r.at === "number" ? r.at : 0,
          ...(isRecord(r.takenFrom) &&
          typeof r.takenFrom.userId === "string" &&
          typeof r.takenFrom.at === "number"
            ? { takenFrom: { userId: r.takenFrom.userId, at: r.takenFrom.at } }
            : {}),
        };
      }
    } catch {
      /* start with nothing private */
    }
    this.file = { sessions };
  }

  record(sessionId: string): PrivateRecord | null {
    return this.file.sessions[sessionId] ?? null;
  }

  isPrivate(sessionId: string): boolean {
    return this.file.sessions[sessionId] !== undefined;
  }

  /** Whether any session of the project is private (a project with none is read as it is). */
  anyIn(projectId: string): boolean {
    return Object.values(this.file.sessions).some((r) => r.projectId === projectId);
  }

  /** Whether a person may read a session: always when it is open, else its owner and the people it names. */
  reads(userId: string | null | undefined, sessionId: string): boolean {
    const r = this.file.sessions[sessionId];
    if (!r) return true;
    return Boolean(userId) && (r.ownerId === userId || r.shared.includes(userId as string));
  }

  makePrivate(sessionId: string, input: { projectId: string; ownerId: string }): PrivateRecord {
    const earlier = this.file.sessions[sessionId];
    const next: PrivateRecord = {
      projectId: input.projectId,
      ownerId: input.ownerId,
      shared: earlier?.shared ?? [],
      at: earlier?.at ?? Date.now(),
    };
    this.file.sessions[sessionId] = next;
    this.persist();
    return next;
  }

  /** The owner opens it to the project again. */
  open(sessionId: string): void {
    if (!this.file.sessions[sessionId]) return;
    delete this.file.sessions[sessionId];
    this.persist();
  }

  /** Replace the list of people a private session is shared with. */
  share(sessionId: string, userIds: string[]): PrivateRecord {
    const r = this.file.sessions[sessionId];
    if (!r) throw new Error("That session is not private.");
    r.shared = [...new Set(userIds.filter((id) => id && id !== r.ownerId))].slice(
      0,
      MAX_SESSION_SHARED_WITH,
    );
    this.persist();
    return r;
  }

  /** Every private session with its record. */
  entries(): [string, PrivateRecord][] {
    return Object.entries(this.file.sessions);
  }

  /**
   * An admin takes over the private session of a person who left the workspace: it is the
   * admin's now, to read, to share or to open. The people it was shared with keep it, and the
   * record says whose it was. The caller decides who may (teamsApi.ts) and writes the audit row.
   */
  takeOver(sessionId: string, adminId: string, now: number = Date.now()): PrivateRecord {
    const r = this.file.sessions[sessionId];
    if (!r) throw new Error("That session is not private.");
    r.takenFrom = { userId: r.ownerId, at: now };
    r.ownerId = adminId;
    r.shared = r.shared.filter((id) => id !== adminId);
    this.persist();
    return r;
  }

  private persist(): void {
    this.store.writeDoc(PRIVACY_DOC, this.file);
  }
}

// ---- the project ledger as one person may read it ------------------------------------------

/** The sessions a ledger event is about, read against the folded state for claims and contentions. */
function sessionsOf(e: ProjectEvent, state: ProjectState): string[] {
  switch (e.kind) {
    case "session.registered":
    case "session.status.reported":
    case "session.closed":
    case "session.crewed":
    case "session.briefed":
    case "claim.requested":
      return [e.payload.sessionId];
    case "claim.granted":
    case "claim.denied":
    case "claim.released":
    case "claim.expired": {
      const c = state.claims[e.payload.claimId];
      return c ? [c.sessionId] : [];
    }
    case "claim.violation": {
      const holder = state.claims[e.payload.holderClaimId];
      return holder ? [e.payload.sessionId, holder.sessionId] : [e.payload.sessionId];
    }
    case "fleet.contention.opened":
      return e.payload.sessionIds;
    case "fleet.contention.resolved":
      return state.contentions[e.payload.contentionId]?.sessionIds ?? [];
    default:
      return [];
  }
}

const HIDDEN_DETAIL = "One of these sessions is private.";

/**
 * One ledger event as a person may be sent it, or null when it is not theirs to read. Of a
 * private session a lead is sent that it was registered (under `PRIVATE_TITLE`), its status and
 * spend, and that it closed; anyone else off its list is sent nothing of it. A contention
 * between a private session and one the person can read is kept, without its detail, so the
 * person knows their session is held.
 */
export function redactEvent(e: ProjectEvent, state: ProjectState, see: See): ProjectEvent | null {
  const about = sessionsOf(e, state);
  if (about.length === 0) return e;
  const sights = about.map(see);
  if (sights.every((s) => s === "all")) return e;
  if (e.kind === "fleet.contention.opened")
    return sights.some((s) => s !== "none")
      ? { ...e, payload: { ...e.payload, detail: HIDDEN_DETAIL } }
      : null;
  if (e.kind === "fleet.contention.resolved")
    return sights.some((s) => s !== "none") ? { ...e, payload: { ...e.payload, note: "" } } : null;
  if (sights.includes("none")) return null;
  // What is left is about one private session, read by a lead: existence and spend.
  switch (e.kind) {
    case "session.registered":
      return { ...e, payload: { ...e.payload, title: PRIVATE_TITLE } };
    case "session.status.reported":
      return {
        ...e,
        payload: {
          sessionId: e.payload.sessionId,
          status: e.payload.status,
          goal: null,
          turn: e.payload.turn,
          summary: "",
          activePaths: [],
          pendingApprovals: 0,
          ...(e.payload.usage ? { usage: e.payload.usage } : {}),
          ...(e.payload.budget !== undefined ? { budget: e.payload.budget } : {}),
        },
      };
    case "session.closed":
      return e;
    default:
      return null;
  }
}

export function redactEvents(
  events: readonly ProjectEvent[],
  state: ProjectState,
  see: See,
): ProjectEvent[] {
  const out: ProjectEvent[] = [];
  for (const e of events) {
    const kept = redactEvent(e, state, see);
    if (kept) out.push(kept);
  }
  return out;
}

/** The folded ledger under the same rules as `redactEvent`. */
export function redactState(state: ProjectState, see: See): ProjectState {
  const hidden = new Map<string, Sight>();
  for (const id of Object.keys(state.sessions)) {
    const s = see(id);
    if (s !== "all") hidden.set(id, s);
  }
  if (hidden.size === 0) return state;
  const sessions: ProjectState["sessions"] = {};
  for (const [id, s] of Object.entries(state.sessions)) {
    const sight = hidden.get(id);
    if (!sight) sessions[id] = s;
    else if (sight === "spend")
      sessions[id] = {
        ...s,
        title: PRIVATE_TITLE,
        crew: null,
        briefs: [],
        report: s.report
          ? {
              sessionId: id,
              status: s.report.status,
              goal: null,
              turn: s.report.turn,
              summary: "",
              activePaths: [],
              pendingApprovals: 0,
              ...(s.report.usage ? { usage: s.report.usage } : {}),
              ...(s.report.budget !== undefined ? { budget: s.report.budget } : {}),
            }
          : null,
      };
  }
  const claims = Object.fromEntries(
    Object.entries(state.claims).filter(([, c]) => !hidden.has(c.sessionId)),
  );
  const contentions: ProjectState["contentions"] = {};
  for (const [id, c] of Object.entries(state.contentions)) {
    const sights = c.sessionIds.map((sid) => hidden.get(sid) ?? "all");
    if (sights.every((s) => s === "all")) contentions[id] = c;
    else if (sights.some((s) => s !== "none"))
      contentions[id] = { ...c, detail: HIDDEN_DETAIL, note: "" };
  }
  return {
    ...state,
    sessions,
    claims,
    contentions,
    violations: state.violations.filter((v) => !hidden.has(v.sessionId)),
  };
}

/**
 * The usage report as a person may read it: a private session's row keeps its tokens and loses
 * its title for a lead, and is not listed for anyone else off its list. The totals are the
 * workspace's spend and stay whole.
 */
export function redactUsage(report: UsageReport, see: See): UsageReport {
  let changed = false;
  const bySession = report.bySession.flatMap((r) => {
    const sight = see(r.sessionId);
    if (sight === "all") return [r];
    changed = true;
    return sight === "spend" ? [{ ...r, title: PRIVATE_TITLE }] : [];
  });
  return changed ? { ...report, bySession } : report;
}
