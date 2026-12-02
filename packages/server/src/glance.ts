/**
 * The glance: one needs-you number for the signed-in person, the top gate with its quorum,
 * the agents running and the tokens spent today; and the widget's vote.
 *
 *   GET  /api/glance?user=<id>       -> GlanceReport
 *   POST /api/glance/vote?user=<id>  GlanceVote -> GlanceVoteResult
 *
 * The phone's Approvals tab, the manager's sentence, the widgets, the menu-bar panel and the
 * push badge all read this one figure (mobile-rail, widgets): approvals the person can still
 * vote on plus handoffs offered to them, never mentions. Everything comes from the summaries
 * of the person's projects (summaries.ts): a count of their sessions and one card per live
 * session, kept current as events arrive, so the glance opens no project and reads no log.
 * The day's tokens come from `UsageDays`, which counts model calls as they land because the
 * logs keep only a logical clock.
 */
import {
  type ApprovalRecord,
  describeRule,
  isRatingsRule,
  minimumRank,
  rankOf,
  requiredVotes,
  ruleFor,
  type SessionState,
} from "@henosis/kernel";
import {
  addUsage,
  DEFAULT_RATING,
  type GlanceGate,
  type GlanceReport,
  type GlanceVote,
  type GlanceVoteResult,
  type Rating,
  type RiskClass,
  ROLE_RANK,
  type Role,
  type Usage,
  ZERO_USAGE,
} from "@henosis/protocol";
import type { SessionHost } from "./host.js";
import { describeCall } from "./notify.js";
import { legacyDoc } from "./storage.js";
import { FileStore, type LiveStore } from "./store/index.js";
import type { ProjectSummary } from "./summaries.js";

export const GLANCE_PATH = "/api/glance";
/** Approve or Deny from a widget: the App Intent's server half (`castGlanceVote`). */
export const GLANCE_VOTE_PATH = "/api/glance/vote";

/** How many calendar days of per-user totals `UsageDays` keeps. */
export const USAGE_DAYS_KEPT = 14;

/** The UTC calendar day of a time, "YYYY-MM-DD". */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The store document the per-day totals are kept in (`usage-days.json` in a folder store). */
export const USAGE_DAYS_DOC = "usage-days";

/**
 * Per-day, per-person token totals, kept as the store's `usage-days` document: the file
 * `<root>/usage-days.json` in a folder store, a row in a database, so the figure survives the
 * machine as well as a restart. The server adds every `agent.model.completed` as it lands,
 * attributed to the session's owner (the same attribution `/api/usage` uses). Writes are
 * debounced.
 */
export class UsageDays {
  private days: Record<string, Record<string, Usage>> = {};
  private readonly store: LiveStore;
  private timer: NodeJS.Timeout | null = null;

  /**
   * `legacyRoot`: a folder that may hold `usage-days.json` from before the totals were kept
   * with the store (a server on a database kept them on its own disk); read once when the
   * store has none yet.
   */
  constructor(
    rootOrStore: string | LiveStore,
    private readonly clock: () => number = () => Date.now(),
    legacyRoot?: string,
  ) {
    this.store = typeof rootOrStore === "string" ? new FileStore(rootOrStore) : rootOrStore;
    try {
      const data = (this.store.readDoc(USAGE_DAYS_DOC) ??
        legacyDoc(legacyRoot, USAGE_DAYS_DOC)) as {
        days?: Record<string, Record<string, Usage>>;
      } | null;
      this.days = data?.days ?? {};
    } catch {
      /* start empty */
    }
  }

  record(userId: string, usage: Partial<Usage> | undefined, at = this.clock()): void {
    if (!usage) return;
    const day = dayOf(at);
    const byUser = this.days[day] ?? {};
    this.days[day] = byUser;
    byUser[userId] = addUsage(byUser[userId] ?? { ...ZERO_USAGE }, usage);
    this.prune(day);
    this.scheduleFlush();
  }

  /** The person's total for a day (today by default). */
  of(userId: string, day = dayOf(this.clock())): Usage {
    return { ...(this.days[day]?.[userId] ?? ZERO_USAGE) };
  }

  today(): string {
    return dayOf(this.clock());
  }

  private prune(latest: string): void {
    const keys = Object.keys(this.days).sort();
    const cutoff = dayOf(Date.parse(`${latest}T00:00:00Z`) - (USAGE_DAYS_KEPT - 1) * 86_400_000);
    for (const k of keys) if (k < cutoff) delete this.days[k];
  }

  private scheduleFlush(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 20);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.store.writeDoc(USAGE_DAYS_DOC, { days: this.days });
  }
}

export interface GlanceSource {
  /**
   * The summaries of the projects the person belongs to, as they stand when the glance is
   * computed (asked for again after a vote, so the answer counts it).
   */
  projects: () => Iterable<ProjectSummary>;
  user: { id: string; name: string } | null;
  /**
   * The role identity gives the person in a session they have not joined, or null when
   * identity does not know them. A joined participant's role wins.
   */
  roleIn: (projectId: string, ownerId: string | null) => Role | null;
  usageDays: UsageDays;
  /** Whether the person may read a session (privacy.ts); absent, every session counts. */
  reads?: ((sessionId: string) => boolean) | undefined;
}

/** Risk classes from the most to the least consequential: the order the top gate is picked in. */
const RISK_ORDER: RiskClass[] = ["irreversible", "external", "exec", "write", "read"];

export function computeGlance(src: GlanceSource, userId: string): GlanceReport {
  let approvals = 0;
  let handoffs = 0;
  const gates: { gate: GlanceGate; rank: number; seq: number }[] = [];
  const agents = { open: 0, live: 0, running: 0, awaitingApproval: 0, blocked: 0 };
  for (const project of src.projects()) {
    // A private session the person is not on the list of is not theirs to count or to vote in.
    const reads = (sessionId: string) => !src.reads || src.reads(sessionId);
    agents.open += project.open - project.privateOpen.filter((id) => !reads(id)).length;
    for (const card of Object.values(project.cards)) {
      const sessionId = card.sessionId;
      if (!reads(sessionId)) continue;
      // The card holds the part of the session's state that is read here, and no more.
      const st = card.state as SessionState;
      const host = { projectId: project.projectId };
      const name = (id: string | null) => (id ? (card.ownerName ?? id) : "someone");
      agents.live += 1;
      if (st.status === "running") agents.running += 1;
      if (st.status === "awaiting_approval") agents.awaitingApproval += 1;
      if (st.status === "blocked") agents.blocked += 1;
      const myRank = rankIn(st, userId, src.roleIn(host.projectId, st.ownerId));
      for (const a of Object.values(st.approvals)) {
        if (a.status !== "pending" || a.ballots[userId]) continue;
        const rule = ruleFor(st.policy.approvals, a.call.risk);
        if (rule === "none" || myRank < minimumRank(rule)) continue;
        approvals += 1;
        const ratings = isRatingsRule(rule);
        const tally = tallyOf(st, a);
        // The act in words, as the inbox and the queue say it; never the tool's own name alone.
        const words = describeCall(a.call);
        gates.push({
          rank: RISK_ORDER.indexOf(a.call.risk),
          seq: a.requestedSeq,
          gate: {
            projectId: host.projectId,
            sessionId,
            title: st.title,
            owner: name(st.ownerId),
            approvalId: a.id,
            call: { name: a.call.name, risk: a.call.risk, what: words.what, code: words.code },
            rule: describeRule(rule),
            ratings,
            votes: tally.votes,
            needed: tally.needed,
            average: tally.average,
            bar: ratings ? rule.ratings.average : null,
          },
        });
      }
      for (const h of Object.values(st.handoffs))
        if (h.status === "pending" && h.to === userId) handoffs += 1;
    }
  }
  gates.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
  return {
    user: src.user,
    needsYou: approvals + handoffs,
    approvals,
    handoffs,
    topGate: gates[0]?.gate ?? null,
    agents,
    tokensToday: src.usageDays.of(userId),
    day: src.usageDays.today(),
  };
}

/** The person's effective rank in a session: as a participant, else as identity would seat them. */
function rankIn(st: SessionState, userId: string, derived: Role | null): number {
  if (st.participants[userId]) return rankOf(st, userId);
  return derived ? ROLE_RANK[derived] : -1;
}

/**
 * A pending gate's count as the quorum meter shows it: approving ballots from voters the rule
 * counts (rated ones under a release gate), how many the rule needs, and the average rating
 * so far (0 with no rater yet under a release gate; null under any other rule).
 */
export function tallyOf(
  st: SessionState,
  a: ApprovalRecord,
): { votes: number; needed: number; average: number | null } {
  const rule = ruleFor(st.policy.approvals, a.call.risk);
  const ratings = isRatingsRule(rule);
  const eligible = Object.entries(a.ballots).filter(
    ([id, b]) => b.vote === "approve" && rankOf(st, id) >= minimumRank(rule),
  );
  const rated = eligible.map(([, b]) => b.rating).filter((r): r is number => r !== null);
  return {
    votes: ratings ? rated.length : eligible.length,
    needed: requiredVotes(rule),
    average:
      ratings && rated.length
        ? Math.round((rated.reduce((n, r) => n + r, 0) / rated.length) * 10) / 10
        : ratings
          ? 0
          : null,
  };
}

/** A vote the server refuses, with the HTTP status the route answers. */
export class GlanceVoteError extends Error {
  constructor(
    readonly status: 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "GlanceVoteError";
  }
}

export interface GlanceVoteSource extends GlanceSource {
  /** The live session the vote names, or null when the server has no such project or session. */
  find: (projectId: string, sessionId: string) => SessionHost | null;
  /** A display name for a person the session has not seated yet. */
  nameOf: (userId: string) => string;
}

/**
 * Approve or Deny from a widget, the App Intent's server half: the same vote as in the session.
 * A plain approve under a release gate sends `DEFAULT_RATING`; under any other rule it carries
 * no rating, as the app's does not; a deny never carries one. A person the session has not seen
 * is seated first, with the role identity gives them, and a rank below the rule's is refused
 * rather than recorded as a voice that does not count. The caller drives the session on.
 */
export function castGlanceVote(
  src: GlanceVoteSource,
  userId: string,
  input: GlanceVote,
): GlanceVoteResult {
  const sh =
    src.reads && !src.reads(input.sessionId) ? null : src.find(input.projectId, input.sessionId);
  if (!sh) throw new GlanceVoteError(404, `unknown session ${input.sessionId}`);
  let st = sh.session.state();
  const a = st.approvals[input.approvalId];
  if (!a) throw new GlanceVoteError(404, `unknown approval ${input.approvalId}`);
  if (a.status !== "pending") throw new GlanceVoteError(409, `already ${a.status}`);
  const rule = ruleFor(st.policy.approvals, a.call.risk);
  if (rule === "none") throw new GlanceVoteError(409, "this call needs no approval");
  const derived = src.roleIn(input.projectId, st.ownerId);
  if (rankIn(st, userId, derived) < minimumRank(rule))
    throw new GlanceVoteError(403, `the rule wants ${describeRule(rule)}`);
  if (!st.participants[userId]) {
    sh.session.join(
      "main",
      { id: userId, kind: "human", name: src.nameOf(userId) },
      derived ?? "observer",
    );
    st = sh.session.state();
  }
  if (a.ballots[userId]) throw new GlanceVoteError(409, "your vote is in");
  const rating: Rating | null =
    input.vote === "approve"
      ? (input.rating ?? (isRatingsRule(rule) ? DEFAULT_RATING : null))
      : null;
  sh.session.vote(
    "main",
    userId,
    input.approvalId,
    input.vote,
    rating ?? undefined,
    input.note || "from a widget",
  );
  const after = sh.session.state();
  const decided = after.approvals[input.approvalId];
  const tally = decided ? tallyOf(after, decided) : { votes: 0, needed: 0, average: null };
  return {
    outcome:
      decided?.status === "granted" || decided?.status === "denied" ? decided.status : "pending",
    rating,
    votes: tally.votes,
    needed: tally.needed,
    glance: computeGlance(src, userId),
  };
}
