/**
 * The session state reducer. `reduce(state, event)` is pure and total: the server, the CLI and
 * the browser fold the same events into the same state. Replay from the log, or from a
 * serialized state plus a tail of events, yields identical results (see replay.ts).
 */
import type {
  Actor,
  ConnectorRef,
  EgressRefusalCode,
  Role,
  SessionEvent,
  SessionPolicy,
  ToolCall,
  ToolResult,
  Usage,
} from "@henosis/protocol";
import {
  addUsage,
  DEFAULT_SESSION_POLICY,
  LEAD_RANK,
  MAIN_BRANCH,
  ROLE_RANK,
  ZERO_USAGE,
} from "@henosis/protocol";
import { type ApprovalRecord, EXPIRY, evaluate, expiredSentence, ruleFor } from "./approvals.js";
import {
  arbitrate,
  type Contention,
  type DirectiveRecord,
  effectiveRank,
  type Intent,
} from "./intent.js";
import { type PlanRecord, planApprovalMet, totalTokens } from "./plans.js";
import { applyChanges, type Tree } from "./workspace.js";

export interface Participant {
  actor: Actor;
  role: Role;
  present: boolean;
  joinedSeq: number;
  lastSeenSeq: number;
}

export interface Handoff {
  id: string;
  from: string;
  to: string;
  status: "pending" | "accepted" | "declined";
  seq: number;
}

export interface TurnRecord {
  turn: number;
  epoch: number;
  startedSeq: number;
  endedSeq: number | null;
  reason: string | null;
  summary: string;
  modelText: string;
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
  /** Tokens the model calls of this turn cost, summed from `agent.model.completed`. */
  usage: Usage;
  /**
   * The personal connectors this turn's model calls could read (docs/24_connectors.md); absent
   * when none. What such a turn said is for the people those connectors are shared with.
   */
  sources?: ConnectorRef[];
}

export interface Checkpoint {
  id: string;
  eventId: string;
  tree: string;
  label: string;
  seq: number;
}

export interface MergeRecord {
  source: string;
  base: string;
  seq: number;
  conflicts: string[];
}

export type SessionStatus =
  | "idle"
  | "running"
  | "paused"
  | "awaiting_approval"
  | "blocked"
  | "cancelled";

export interface BlockedWrite {
  path: string;
  holderSessionId: string;
  claimId: string;
  seq: number;
}

export interface FleetContentionMirror {
  id: string;
  kind: "claim" | "path-overlap" | "merge-conflict";
  sessionIds: string[];
  resource: string;
  resolved: boolean;
  seq: number;
}

export interface SessionState {
  sessionId: string;
  title: string;
  projectId: string;
  ownerId: string | null;
  policy: SessionPolicy;
  branch: string;
  head: string | null;
  seq: number;
  participants: Record<string, Participant>;
  driver: string | null;
  directives: Record<string, DirectiveRecord>;
  contentions: Record<string, Contention>;
  intent: Intent;
  consumedInterrupts: string[];
  epoch: number;
  turn: number;
  currentTurn: TurnRecord | null;
  turns: TurnRecord[];
  approvals: Record<string, ApprovalRecord>;
  /** Plan first: every plan the agent proposed, by id; `activePlanId` is the latest. */
  plans: Record<string, PlanRecord>;
  activePlanId: string | null;
  handoffs: Record<string, Handoff>;
  workspace: Tree;
  /** Paths left with conflict markers by a merge, cleared when rewritten. */
  openConflicts: string[];
  checkpoints: Checkpoint[];
  branches: Record<string, { from: string; fromCheckpoint: string; seq: number }>;
  merges: MergeRecord[];
  notes: { actor: string; text: string; seq: number }[];
  /** Writes refused because another session in the project holds a claim. */
  blockedWrites: BlockedWrite[];
  /** Fleet-level contentions this session is part of, mirrored from the project ledger. */
  fleetContentions: Record<string, FleetContentionMirror>;
  /** Tokens used on this branch so far (inherited history included), per `agent.model.completed`. */
  usage: Usage;
  /**
   * The guard's taint on this branch (docs/21_network_and_guard.md): the private sources and
   * the untrusted ones (web pages) its tool results declared, with the turn each was first
   * read in. It never clears: what was read can sit in a file or a summary for good.
   */
  taint: { private: TaintSource[]; untrusted: TaintSource[] };
  /** The workspace firewall on this branch: hosts reached, and the calls it refused. */
  egress: { reached: string[]; refused: EgressRefusal[] };
  /**
   * The personal connectors set aside on this branch right now, with the people present they
   * are not shared with (docs/24_connectors.md). The session host writes it; empty when none.
   */
  connectorsAside: { connector: ConnectorRef; because: string[] }[];
  status: SessionStatus;
}

export interface TaintSource {
  label: string;
  turn: number;
  seq: number;
}

export interface EgressRefusal {
  callId: string;
  host: string;
  code: EgressRefusalCode;
  reason: string;
  turn: number;
  seq: number;
}

export function initialState(branch: string = MAIN_BRANCH): SessionState {
  return {
    sessionId: "",
    title: "",
    projectId: "default",
    ownerId: null,
    policy: { ...DEFAULT_SESSION_POLICY },
    branch,
    head: null,
    seq: -1,
    participants: {},
    driver: null,
    directives: {},
    contentions: {},
    intent: {
      goal: null,
      steers: {},
      constraints: [],
      control: "running",
      interrupt: false,
      contendedScopes: [],
    },
    consumedInterrupts: [],
    epoch: 0,
    turn: 0,
    currentTurn: null,
    turns: [],
    approvals: {},
    plans: {},
    activePlanId: null,
    handoffs: {},
    workspace: {},
    openConflicts: [],
    checkpoints: [],
    branches: {},
    merges: [],
    notes: [],
    blockedWrites: [],
    fleetContentions: {},
    usage: { ...ZERO_USAGE },
    taint: { private: [], untrusted: [] },
    egress: { reached: [], refused: [] },
    connectorsAside: [],
    status: "idle",
  };
}

export function rankOf(state: SessionState, actorId: string): number {
  const p = state.participants[actorId];
  if (!p) return -1;
  return effectiveRank(p.role, state.driver === actorId);
}

export function isHuman(state: SessionState, actorId: string): boolean {
  return state.participants[actorId]?.actor.kind === "human";
}

/** Plan first: the running step of the active plan with its zero-based index; null when none. */
export function runningStep(
  state: SessionState,
): { planId: string; stepId: string; index: number } | null {
  const plan = state.activePlanId ? state.plans[state.activePlanId] : undefined;
  if (!plan) return null;
  const index = plan.steps.findIndex((st) => st.status === "running");
  const step = plan.steps[index];
  return index >= 0 && step ? { planId: plan.id, stepId: step.id, index } : null;
}

/**
 * The parts of a state that only grow at the end, with the event that adds to each. What is
 * in them is never changed once it is there (a finished turn, a note, a checkpoint), and
 * they are most of a long session's state: every turn with what its tools returned.
 */
const GROWS = {
  turns: "agent.turn.ended",
  notes: "note.posted",
  checkpoints: "checkpoint.created",
} as const satisfies Partial<Record<keyof SessionState, SessionEvent["kind"]>>;

/**
 * A copy of `prev` that `reduceInto` may write to for these events. The parts that only grow
 * are not copied: their list is shared with `prev` when none of the events adds to it, and
 * copied as a list (the same entries, never written to) when one does. Everything else is
 * copied whole, as it always was. So one event on a long session costs what the session's
 * people, plans and directives hold, not every turn it ever ran.
 */
function copyFor(prev: SessionState, events: readonly SessionEvent[]): SessionState {
  const { turns, notes, checkpoints, ...rest } = prev;
  const grown = { turns, notes, checkpoints };
  const copied = structuredClone(rest) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  // The keys stay in the order they were in: a state is hashed and compared as it is laid out.
  for (const key of Object.keys(prev)) {
    if (key in GROWS) {
      const k = key as keyof typeof GROWS;
      out[key] = events.some((e) => e.kind === GROWS[k]) ? grown[k].slice() : grown[k];
    } else out[key] = copied[key];
  }
  return out as unknown as SessionState;
}

/** Henosis one event. Returns a new state; the input is not mutated. */
export function reduce(prev: SessionState, e: SessionEvent): SessionState {
  return reduceInto(copyFor(prev, [e]), e);
}

/**
 * Applies `e` to `s` in place. `reduce` copies first so it stays pure; `fold` copies once and
 * walks a whole log with this, so folding n events costs one copy of the state, not n.
 */
function reduceInto(s: SessionState, e: SessionEvent): SessionState {
  s.head = e.id;
  s.seq = e.seq;
  s.branch = e.branch;
  const p = s.participants[e.actor];
  if (p) p.lastSeenSeq = e.seq;

  switch (e.kind) {
    case "session.created":
      s.sessionId = e.payload.sessionId;
      s.title = e.payload.title;
      s.policy = e.payload.policy;
      s.projectId = e.payload.projectId;
      s.ownerId = e.payload.ownerId;
      break;

    case "participant.joined": {
      const { actor, role } = e.payload;
      const existing = s.participants[actor.id];
      const storedRole: Role = role === "driver" ? "contributor" : role;
      s.participants[actor.id] = {
        actor,
        role:
          existing && ROLE_RANK[existing.role] > ROLE_RANK[storedRole] ? existing.role : storedRole,
        present: true,
        joinedSeq: existing?.joinedSeq ?? e.seq,
        lastSeenSeq: e.seq,
      };
      if (s.driver === null && actor.kind === "human" && (role === "driver" || role === "owner")) {
        s.driver = actor.id;
      }
      break;
    }

    case "participant.left": {
      const q = s.participants[e.payload.actorId];
      if (q) q.present = false;
      break;
    }

    case "role.changed": {
      const q = s.participants[e.payload.actorId];
      if (!q) break;
      if (e.payload.role === "driver") {
        s.driver = e.payload.actorId;
        if (ROLE_RANK[q.role] < ROLE_RANK.contributor) q.role = "contributor";
      } else {
        q.role = e.payload.role;
        if (e.payload.role === "observer" && s.driver === e.payload.actorId) s.driver = null;
      }
      recompute(s);
      break;
    }

    case "directive.submitted": {
      const { directiveId, input } = e.payload;
      const rank = rankOf(s, e.actor);
      s.directives[directiveId] = {
        id: directiveId,
        author: e.actor,
        input,
        rank,
        epoch: s.epoch,
        seq: e.seq,
        merged: false,
        origin: "session",
        status: "active",
        contentionId: null,
      };
      for (const id of input.supersedes) {
        const target = s.directives[id];
        if (target && (target.author === e.actor || rank > target.rank))
          target.status = "superseded";
      }
      recompute(s);
      break;
    }

    case "directive.withdrawn": {
      const d = s.directives[e.payload.directiveId];
      if (d) d.status = "withdrawn";
      recompute(s);
      break;
    }

    case "contention.resolved": {
      const c = s.contentions[e.payload.contentionId];
      if (!c) break;
      c.resolved = true;
      for (const id of c.directiveIds) {
        const d = s.directives[id];
        if (!d) continue;
        d.status = id === e.payload.winner ? "active" : "superseded";
      }
      recompute(s);
      break;
    }

    case "agent.turn.started": {
      s.epoch += 1;
      s.turn = e.payload.turn;
      for (const d of Object.values(s.directives)) {
        if (d.input.interrupt && d.status === "active" && !s.consumedInterrupts.includes(d.id)) {
          s.consumedInterrupts.push(d.id);
        }
      }
      s.currentTurn = {
        turn: e.payload.turn,
        epoch: s.epoch,
        startedSeq: e.seq,
        endedSeq: null,
        reason: null,
        summary: "",
        modelText: "",
        toolCalls: [],
        toolResults: [],
        usage: { ...ZERO_USAGE },
      };
      recompute(s);
      break;
    }

    case "agent.model.completed": {
      if (s.currentTurn) {
        s.currentTurn.modelText = e.payload.text;
        s.currentTurn.toolCalls.push(...e.payload.toolCalls);
        s.currentTurn.usage = addUsage(s.currentTurn.usage, e.payload.usage);
        for (const src of e.payload.sources ?? []) {
          const had = s.currentTurn.sources ?? [];
          if (!had.some((x) => x.id === src.id)) s.currentTurn.sources = [...had, src];
        }
      }
      s.usage = addUsage(s.usage, e.payload.usage);
      break;
    }

    case "agent.tool.requested":
      break;

    case "agent.tool.completed": {
      s.currentTurn?.toolResults.push(e.payload.result);
      for (const kind of ["private", "untrusted"] as const)
        for (const label of e.payload.result[kind] ?? [])
          if (!s.taint[kind].some((t) => t.label === label))
            s.taint[kind].push({ label, turn: s.turn, seq: e.seq });
      break;
    }

    case "agent.turn.ended": {
      if (s.currentTurn) {
        s.currentTurn.endedSeq = e.seq;
        s.currentTurn.reason = e.payload.reason;
        s.currentTurn.summary = e.payload.summary;
        s.turns.push(s.currentTurn);
        s.currentTurn = null;
      }
      break;
    }

    case "approval.requested": {
      // The step the call waits at: from the payload, or (older logs) the step running right now.
      const running = runningStep(s);
      const planId = e.payload.planId ?? running?.planId ?? null;
      const stepIndex =
        e.payload.stepIndex ?? (running && running.planId === planId ? running.index : null);
      s.approvals[e.payload.approvalId] = {
        id: e.payload.approvalId,
        call: e.payload.call,
        votes: {},
        ballots: {},
        status: "pending",
        requestedSeq: e.seq,
        turn: s.turn,
        planId,
        stepIndex,
        ...(e.payload.guard ? { guard: e.payload.guard } : {}),
      };
      break;
    }

    case "approval.voted": {
      const a = s.approvals[e.payload.approvalId];
      if (a?.status !== "pending" || !isHuman(s, e.actor)) break;
      a.votes[e.actor] = e.payload.vote;
      a.ballots[e.actor] = {
        vote: e.payload.vote,
        rating: e.payload.rating ?? null,
        note: e.payload.note ?? "",
        ...(e.payload.override ? { override: true } : {}),
      };
      a.status = evaluate(ruleFor(s.policy.approvals, a.call.risk), a.ballots, (id) =>
        rankOf(s, id),
      );
      break;
    }

    case "approval.expired": {
      // Only a request still waiting can run out of time; one a person already settled stays
      // as they left it. Nothing is approved by default: the request is denied.
      const a = s.approvals[e.payload.approvalId];
      if (a?.status !== "pending") break;
      a.status = "denied";
      a.expired = { seq: e.seq, hours: e.payload.hours };
      break;
    }

    case "plan.expired": {
      const p = s.plans[e.payload.planId];
      if (p?.status !== "proposed") break;
      p.status = "rejected";
      p.decidedBy = EXPIRY;
      p.note = expiredSentence("plan", e.payload.hours);
      p.expired = { seq: e.seq, hours: e.payload.hours };
      break;
    }

    case "plan.proposed": {
      const { planId, turn, goal, steps, estTokens, rationale } = e.payload;
      const previous = s.activePlanId ? s.plans[s.activePlanId] : undefined;
      if (previous && previous.id !== planId) previous.supersededBy = planId;
      s.plans[planId] = {
        id: planId,
        turn,
        goal,
        steps: steps.map((st) => ({
          id: st.id,
          title: st.title,
          detail: st.detail,
          estTokens: st.estTokens,
          risk: st.risk,
          status: "pending",
          actualTokens: 0,
          startedTokens: 0,
          startedTurn: null,
          note: "",
        })),
        estTokens,
        rationale,
        ratings: {},
        status: "proposed",
        decidedBy: null,
        note: "",
        proposedSeq: e.seq,
        supersededBy: null,
      };
      s.activePlanId = planId;
      break;
    }

    case "plan.rated": {
      const p = s.plans[e.payload.planId];
      if (p?.status !== "proposed") break;
      if (!isHuman(s, e.actor) || rankOf(s, e.actor) < ROLE_RANK.contributor) break;
      p.ratings[e.actor] = { rating: e.payload.rating, note: e.payload.note, seq: e.seq };
      // The fold decides: no second event, so every replica agrees on when the bar was met.
      if (planApprovalMet(s.policy.planApproval, p)) {
        p.status = "approved";
        p.decidedBy = "policy";
      }
      break;
    }

    case "plan.decided": {
      const p = s.plans[e.payload.planId];
      if (!p || p.status === "done") break;
      p.status = e.payload.status;
      p.decidedBy = e.payload.by;
      p.note = e.payload.note;
      break;
    }

    case "plan.step.started": {
      const p = s.plans[e.payload.planId];
      const st = p?.steps.find((x) => x.id === e.payload.stepId);
      if (!p || !st || p.status !== "approved" || st.status !== "pending") break;
      st.status = "running";
      st.startedTokens = totalTokens(s.usage);
      st.startedTurn = e.payload.turn;
      break;
    }

    case "plan.step.completed": {
      const p = s.plans[e.payload.planId];
      const st = p?.steps.find((x) => x.id === e.payload.stepId);
      if (!p || !st || st.status !== "running") break;
      st.status = "done";
      st.actualTokens = e.payload.tokens;
      st.note = e.payload.note;
      if (p.status === "approved" && p.steps.every((x) => x.status === "done")) p.status = "done";
      break;
    }

    case "handoff.requested": {
      s.handoffs[e.payload.handoffId] = {
        id: e.payload.handoffId,
        from: e.actor,
        to: e.payload.to,
        status: "pending",
        seq: e.seq,
      };
      break;
    }

    case "handoff.accepted": {
      const h = s.handoffs[e.payload.handoffId];
      if (h?.status !== "pending" || e.actor !== h.to) break;
      h.status = "accepted";
      s.driver = h.to;
      const q = s.participants[h.to];
      if (q && ROLE_RANK[q.role] < ROLE_RANK.contributor) q.role = "contributor";
      recompute(s);
      break;
    }

    case "handoff.declined": {
      const h = s.handoffs[e.payload.handoffId];
      if (h && h.status === "pending") h.status = "declined";
      break;
    }

    case "checkpoint.created": {
      s.checkpoints.push({
        id: e.payload.checkpointId,
        eventId: e.id,
        tree: e.payload.tree,
        label: e.payload.label,
        seq: e.seq,
      });
      break;
    }

    case "workspace.changed": {
      s.workspace = applyChanges(s.workspace, e.payload.changes);
      s.openConflicts = s.openConflicts.filter((path) => !(path in e.payload.changes));
      break;
    }

    case "branch.created": {
      s.branches[e.payload.branch] = {
        from: e.payload.fromBranch,
        fromCheckpoint: e.payload.fromCheckpoint,
        seq: e.seq,
      };
      break;
    }

    case "branch.merged": {
      s.workspace = applyChanges(s.workspace, e.payload.tree);
      s.openConflicts = [...new Set([...s.openConflicts, ...e.payload.conflicts])].sort();
      s.merges.push({
        source: e.payload.source,
        base: e.payload.base,
        seq: e.seq,
        conflicts: e.payload.conflicts,
      });
      for (const c of e.payload.carried) {
        s.directives[c.id] = {
          id: c.id,
          author: c.author,
          input: c.input,
          rank: c.rank,
          epoch: s.epoch,
          seq: e.seq,
          merged: true,
          origin: "session",
          status: "active",
          contentionId: null,
        };
      }
      recompute(s);
      break;
    }

    case "note.posted":
      s.notes.push({ actor: e.actor, text: e.payload.text, seq: e.seq });
      break;

    case "project.directive.applied": {
      s.directives[e.payload.directiveId] = {
        id: e.payload.directiveId,
        author: e.payload.author,
        input: e.payload.input,
        rank: LEAD_RANK,
        epoch: s.epoch,
        seq: e.seq,
        merged: false,
        origin: "project",
        status: "active",
        contentionId: null,
      };
      recompute(s);
      break;
    }

    case "project.directive.withdrawn": {
      const d = s.directives[e.payload.directiveId];
      if (d) d.status = "withdrawn";
      recompute(s);
      break;
    }

    case "workspace.blocked":
      s.blockedWrites.push({ ...e.payload, seq: e.seq });
      break;

    case "egress.refused":
      s.egress.refused.push({ ...e.payload, turn: s.turn, seq: e.seq });
      // The log keeps every refusal; the state keeps the recent ones.
      if (s.egress.refused.length > 50) s.egress.refused.splice(0, s.egress.refused.length - 50);
      break;

    case "connectors.changed":
      s.connectorsAside = e.payload.aside;
      break;

    case "egress.reached":
      if (!s.egress.reached.includes(e.payload.host)) s.egress.reached.push(e.payload.host);
      break;

    case "fleet.contention.mirrored":
      s.fleetContentions[e.payload.contentionId] = {
        id: e.payload.contentionId,
        kind: e.payload.kind,
        sessionIds: e.payload.sessionIds,
        resource: e.payload.resource,
        resolved: e.payload.resolved,
        seq: e.seq,
      };
      break;
  }

  s.status = deriveStatus(s);
  return s;
}

function recompute(s: SessionState): void {
  const result = arbitrate(Object.values(s.directives), Object.values(s.contentions), {
    rankOf: (id) => rankOf(s, id),
    driver: s.driver,
    policy: s.policy.contention,
    epoch: s.epoch,
    consumedInterrupts: new Set(s.consumedInterrupts),
  });
  for (const [id, status] of Object.entries(result.statuses)) {
    const d = s.directives[id];
    if (d && d.status !== "withdrawn" && d.status !== "superseded") d.status = status;
  }
  s.contentions = {};
  for (const c of result.contentions) {
    s.contentions[c.id] = c;
    for (const id of c.directiveIds) {
      const d = s.directives[id];
      if (d) d.contentionId = c.id;
    }
  }
  s.intent = result.intent;
}

function deriveStatus(s: SessionState): SessionStatus {
  if (s.intent.control === "cancelled") return "cancelled";
  if (Object.values(s.approvals).some((a) => a.status === "pending")) return "awaiting_approval";
  if (s.intent.control === "paused") return "paused";
  const goalContended = s.intent.contendedScopes.includes("goal");
  if (goalContended || s.openConflicts.length > 0) return "blocked";
  if (s.currentTurn) return "running";
  return "idle";
}

export function fold(events: readonly SessionEvent[], from?: SessionState): SessionState {
  const s = from ? copyFor(from, events) : initialState(events[0]?.branch ?? MAIN_BRANCH);
  for (const e of events) reduceInto(s, e);
  return s;
}
