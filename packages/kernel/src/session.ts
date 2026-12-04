/**
 * Session: the command layer over the log. Every mutation validates authority against the
 * current state, appends an event, and refolds. This is the one path the server, the CLI,
 * the runner and the tests use, so authority rules live in exactly one place.
 */
import type {
  Actor,
  ConnectorRef,
  DirectiveInput,
  EgressRefusalCode,
  EventBody,
  GuardNote,
  RiskClass,
  Role,
  SessionEvent,
  SessionPolicy,
  ToolCall,
  ToolResult,
  Usage,
} from "@henosis/protocol";
import {
  DirectiveInput as DirectiveInputSchema,
  MAIN_BRANCH,
  Rating,
  RiskClass as RiskClassSchema,
  ROLE_RANK,
} from "@henosis/protocol";
import { EXPIRY, requiresApproval } from "./approvals.js";
import { shortId } from "./hash.js";
import { type SerializedLog, SessionLog } from "./log.js";
import { planMerge } from "./merge.js";
import { activePlan, type PlanRecord, totalTokens } from "./plans.js";
import { fold, rankOf, reduce, runningStep, type SessionState } from "./state.js";
import { MAX_EDIT_CHARS, workspacePath } from "./work.js";
import { type BlobStore, blobHash, MemoryBlobStore, treeHash } from "./workspace.js";

export class KernelError extends Error {
  constructor(
    public readonly code: "unauthorized" | "not_found" | "invalid" | "conflict" | "unknown_branch",
    message: string,
  ) {
    super(message);
  }
}

export type EventListener = (event: SessionEvent, state: SessionState) => void;

/** One step as the agent proposes it; the kernel numbers steps without an id (s1, s2...). */
export interface PlanStepInput {
  id?: string | undefined;
  title: string;
  detail?: string | undefined;
  estTokens?: number | undefined;
  risk?: RiskClass | undefined;
}

export interface PlanInput {
  steps: PlanStepInput[];
  rationale?: string | undefined;
  /** Defaults to the session's goal; a plan is always for one goal. */
  goal?: string | undefined;
}

export interface SessionOptions {
  store?: BlobStore;
  log?: SessionLog;
}

export class Session {
  readonly log: SessionLog;
  readonly store: BlobStore;
  private readonly states = new Map<string, SessionState>();
  private readonly listeners = new Set<EventListener>();

  constructor(opts: SessionOptions = {}) {
    this.log = opts.log ?? new SessionLog();
    this.store = opts.store ?? new MemoryBlobStore();
    for (const b of this.log.branchNames()) this.states.set(b, fold(this.log.eventsOf(b)));
  }

  static create(
    sessionId: string,
    title: string,
    policy: SessionPolicy,
    opts: SessionOptions & { projectId?: string; ownerId?: string | null } = {},
  ): Session {
    const s = new Session(opts);
    s.emit(MAIN_BRANCH, "system", {
      kind: "session.created",
      payload: {
        sessionId,
        title,
        policy,
        projectId: opts.projectId ?? "default",
        ownerId: opts.ownerId ?? null,
      },
    });
    return s;
  }

  static fromSerialized(data: SerializedLog, store?: BlobStore): Session {
    const opts: SessionOptions = { log: SessionLog.fromSerialized(data) };
    if (store) opts.store = store;
    return new Session(opts);
  }

  onEvent(fn: EventListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  state(branch: string = MAIN_BRANCH): SessionState {
    const s = this.states.get(branch);
    if (!s) throw new KernelError("unknown_branch", `unknown branch ${branch}`);
    return s;
  }

  branches(): string[] {
    return this.log.branchNames();
  }

  events(branch: string = MAIN_BRANCH): SessionEvent[] {
    return this.log.eventsOf(branch);
  }

  // ---- participants -------------------------------------------------------------------

  join(branch: string, actor: Actor, role: Role): SessionEvent {
    return this.emit(branch, actor.id, { kind: "participant.joined", payload: { actor, role } });
  }

  leave(branch: string, actorId: string): SessionEvent {
    return this.emit(branch, actorId, { kind: "participant.left", payload: { actorId } });
  }

  setRole(branch: string, by: string, actorId: string, role: Role): SessionEvent {
    const s = this.state(branch);
    const myRank = rankOf(s, by);
    const grantRank = ROLE_RANK[role];
    if (
      myRank < ROLE_RANK.owner &&
      !(myRank >= ROLE_RANK.driver && grantRank <= ROLE_RANK.driver)
    ) {
      throw new KernelError("unauthorized", `${by} cannot grant role ${role}`);
    }
    if (!s.participants[actorId])
      throw new KernelError("not_found", `unknown participant ${actorId}`);
    return this.emit(branch, by, { kind: "role.changed", payload: { actorId, role, by } });
  }

  // ---- steering -----------------------------------------------------------------------

  directive(
    branch: string,
    actorId: string,
    raw: DirectiveInput | Partial<DirectiveInput>,
  ): SessionEvent {
    const s = this.state(branch);
    this.requireParticipant(s, actorId);
    const input = DirectiveInputSchema.parse(raw);
    const rank = rankOf(s, actorId);
    if (rank < ROLE_RANK.contributor) {
      throw new KernelError("unauthorized", `${actorId} is an observer and cannot steer`);
    }
    if ((input.mode === "resume" || input.mode === "cancel") && rank < ROLE_RANK.driver) {
      throw new KernelError("unauthorized", `${input.mode} requires the driver or an owner`);
    }
    const directiveId = shortId("dir", branch, s.seq + 1, actorId, input);
    return this.emit(branch, actorId, {
      kind: "directive.submitted",
      payload: { directiveId, input },
    });
  }

  withdraw(branch: string, actorId: string, directiveId: string): SessionEvent {
    const s = this.state(branch);
    const d = s.directives[directiveId];
    if (!d) throw new KernelError("not_found", `unknown directive ${directiveId}`);
    if (d.author !== actorId && rankOf(s, actorId) < ROLE_RANK.owner) {
      throw new KernelError("unauthorized", "only the author or an owner can withdraw");
    }
    return this.emit(branch, actorId, { kind: "directive.withdrawn", payload: { directiveId } });
  }

  resolve(
    branch: string,
    actorId: string,
    contentionId: string,
    winner: string | null,
    replacement?: DirectiveInput,
  ): SessionEvent {
    const s = this.state(branch);
    const c = s.contentions[contentionId];
    if (!c || c.resolved) throw new KernelError("not_found", `no open contention ${contentionId}`);
    if (rankOf(s, actorId) < ROLE_RANK.driver) {
      throw new KernelError(
        "unauthorized",
        "resolving a contention requires the driver or an owner",
      );
    }
    if (winner !== null && !c.directiveIds.includes(winner)) {
      throw new KernelError("invalid", "winner is not part of the contention");
    }
    let replacementDirectiveId: string | null = null;
    if (replacement) {
      const ev = this.directive(branch, actorId, { ...replacement, scope: c.scope, mode: "steer" });
      if (ev.kind === "directive.submitted") replacementDirectiveId = ev.payload.directiveId;
    }
    return this.emit(branch, actorId, {
      kind: "contention.resolved",
      payload: { contentionId, winner, replacementDirectiveId },
    });
  }

  // ---- approvals ----------------------------------------------------------------------

  vote(
    branch: string,
    actorId: string,
    approvalId: string,
    vote: "approve" | "deny",
    rating?: number,
    note = "",
    override = false,
  ): SessionEvent {
    const s = this.state(branch);
    const a = s.approvals[approvalId];
    if (!a) throw new KernelError("not_found", `unknown approval ${approvalId}`);
    if (a.status !== "pending") throw new KernelError("conflict", "approval already decided");
    const p = s.participants[actorId];
    if (p?.actor.kind !== "human") throw new KernelError("unauthorized", "only humans vote");
    return this.emit(branch, actorId, {
      kind: "approval.voted",
      payload: {
        approvalId,
        vote,
        note,
        ...(rating === undefined ? {} : { rating }),
        ...(override ? { override: true } : {}),
      },
    });
  }

  // ---- plan first ---------------------------------------------------------------------

  /** The agent (or anyone in the session) proposes a plan for the current goal. */
  proposePlan(branch: string, actorId: string, input: PlanInput): SessionEvent {
    const s = this.state(branch);
    this.requireParticipant(s, actorId);
    const goal = input.goal ?? s.intent.goal?.text;
    if (!goal) throw new KernelError("invalid", "there is no goal to plan for");
    if (!input.steps.length) throw new KernelError("invalid", "a plan needs at least one step");
    const seen = new Set<string>();
    const steps = input.steps.map((st, i) => {
      const id = st.id?.trim() || `s${i + 1}`;
      if (seen.has(id)) throw new KernelError("invalid", `duplicate step id ${id}`);
      seen.add(id);
      if (!st.title.trim()) throw new KernelError("invalid", `step ${id} needs a title`);
      const estTokens = Math.max(0, Math.round(st.estTokens ?? 0));
      const risk = RiskClassSchema.safeParse(st.risk ?? "write");
      if (!risk.success) throw new KernelError("invalid", `step ${id}: unknown risk ${st.risk}`);
      return { id, title: st.title.trim(), detail: st.detail ?? "", estTokens, risk: risk.data };
    });
    const planId = shortId("plan", branch, s.seq + 1, goal, steps);
    return this.emit(branch, actorId, {
      kind: "plan.proposed",
      payload: {
        planId,
        turn: s.turn,
        goal,
        steps,
        estTokens: steps.reduce((n, st) => n + st.estTokens, 0),
        rationale: input.rationale ?? "",
      },
    });
  }

  /** A human at contributor rank or above rates a proposed plan 1..5; the fold decides. */
  ratePlan(
    branch: string,
    actorId: string,
    planId: string,
    rating: number,
    note = "",
  ): SessionEvent {
    const s = this.state(branch);
    const p = this.requirePlan(s, planId);
    if (p.status !== "proposed") throw new KernelError("conflict", `plan is already ${p.status}`);
    if (s.participants[actorId]?.actor.kind !== "human")
      throw new KernelError("unauthorized", "only humans rate a plan");
    if (rankOf(s, actorId) < ROLE_RANK.contributor)
      throw new KernelError("unauthorized", "rating a plan requires contributor or above");
    const parsed = Rating.safeParse(rating);
    if (!parsed.success) throw new KernelError("invalid", "a rating is a whole number from 1 to 5");
    return this.emit(branch, actorId, {
      kind: "plan.rated",
      payload: { planId, rating: parsed.data, note },
    });
  }

  /** The driver or an owner decides a plan outright, over or before the ratings. */
  decidePlan(
    branch: string,
    actorId: string,
    planId: string,
    status: "approved" | "revise" | "rejected",
    note = "",
  ): SessionEvent {
    const s = this.state(branch);
    const p = this.requirePlan(s, planId);
    if (p.status !== "proposed" && p.status !== "approved")
      throw new KernelError("conflict", `plan is already ${p.status}`);
    if (rankOf(s, actorId) < ROLE_RANK.driver)
      throw new KernelError("unauthorized", "deciding a plan requires the driver or an owner");
    return this.emit(branch, actorId, {
      kind: "plan.decided",
      payload: { planId, status, note, by: actorId },
    });
  }

  /**
   * Start a step of the approved plan; the step that was running completes first, with the
   * tokens spent since it started. Returns null when the step is already running.
   */
  startStep(
    branch: string,
    actorId: string,
    planId: string | null,
    stepId: string,
  ): SessionEvent | null {
    const s = this.state(branch);
    this.requireParticipant(s, actorId);
    const p = planId ? this.requirePlan(s, planId) : activePlan(s);
    if (!p) throw new KernelError("not_found", "no plan to work on");
    if (p.status !== "approved") throw new KernelError("conflict", `plan is ${p.status}`);
    const st = p.steps.find((x) => x.id === stepId);
    if (!st) throw new KernelError("not_found", `unknown step ${stepId}`);
    if (st.status === "running") return null;
    if (st.status === "done") throw new KernelError("conflict", `step ${stepId} is done`);
    const running = p.steps.find((x) => x.status === "running");
    if (running) this.completeStep(branch, actorId, p.id, running.id);
    return this.emit(branch, actorId, {
      kind: "plan.step.started",
      payload: { planId: p.id, stepId, turn: s.turn },
    });
  }

  /** Complete a running step; the tokens are what the branch spent since the step started. */
  completeStep(
    branch: string,
    actorId: string,
    planId: string | null,
    stepId: string,
    note = "",
  ): SessionEvent {
    const s = this.state(branch);
    this.requireParticipant(s, actorId);
    const p = planId ? this.requirePlan(s, planId) : activePlan(s);
    if (!p) throw new KernelError("not_found", "no plan to work on");
    const st = p.steps.find((x) => x.id === stepId);
    if (!st) throw new KernelError("not_found", `unknown step ${stepId}`);
    if (st.status !== "running") throw new KernelError("conflict", `step ${stepId} is not running`);
    const tokens = Math.max(0, totalTokens(s.usage) - st.startedTokens);
    return this.emit(branch, actorId, {
      kind: "plan.step.completed",
      payload: { planId: p.id, stepId, turn: s.turn, tokens, note },
    });
  }

  // ---- handoff ------------------------------------------------------------------------

  requestHandoff(branch: string, actorId: string, to: string): SessionEvent {
    const s = this.state(branch);
    if (actorId !== s.driver && rankOf(s, actorId) < ROLE_RANK.owner) {
      throw new KernelError("unauthorized", "only the driver or an owner can hand off");
    }
    if (!s.participants[to]) throw new KernelError("not_found", `unknown participant ${to}`);
    const handoffId = shortId("ho", branch, s.seq + 1, actorId, to);
    return this.emit(branch, actorId, { kind: "handoff.requested", payload: { handoffId, to } });
  }

  acceptHandoff(branch: string, actorId: string, handoffId: string): SessionEvent {
    const s = this.state(branch);
    const h = s.handoffs[handoffId];
    if (h?.status !== "pending") throw new KernelError("not_found", "no pending handoff");
    if (h.to !== actorId)
      throw new KernelError("unauthorized", "handoff is addressed to someone else");
    return this.emit(branch, actorId, { kind: "handoff.accepted", payload: { handoffId } });
  }

  declineHandoff(branch: string, actorId: string, handoffId: string): SessionEvent {
    const s = this.state(branch);
    const h = s.handoffs[handoffId];
    if (h?.status !== "pending") throw new KernelError("not_found", "no pending handoff");
    if (h.to !== actorId)
      throw new KernelError("unauthorized", "handoff is addressed to someone else");
    return this.emit(branch, actorId, { kind: "handoff.declined", payload: { handoffId } });
  }

  // ---- workspace, checkpoints, branches ----------------------------------------------

  writeFile(branch: string, actorId: string, path: string, content: string): SessionEvent {
    const hash = this.store.put(content);
    return this.emit(branch, actorId, {
      kind: "workspace.changed",
      payload: { changes: { [path]: hash } },
    });
  }

  deleteFile(branch: string, actorId: string, path: string): SessionEvent {
    return this.emit(branch, actorId, {
      kind: "workspace.changed",
      payload: { changes: { [path]: null } },
    });
  }

  /**
   * A person writes a file: the same `workspace.changed` the agent's write records, in their
   * name, on the branch they are on. A contributor or above may; an observer reads. `base` is
   * the blob hash the person's edit started from (null: the file did not exist): when the file
   * has moved on since (the agent rewrote it, someone else saved), the write is refused and
   * nothing is lost. Returns null when the content is what the file already holds.
   */
  edit(
    branch: string,
    actorId: string,
    rawPath: string,
    content: string,
    base?: string | null,
  ): SessionEvent | null {
    const s = this.state(branch);
    this.requireParticipant(s, actorId);
    if (s.participants[actorId]?.actor.kind !== "human")
      throw new KernelError(
        "unauthorized",
        "an edit is a person's; the agent writes with its tools",
      );
    if (rankOf(s, actorId) < ROLE_RANK.contributor)
      throw new KernelError("unauthorized", `${actorId} is an observer and cannot write files`);
    const path = workspacePath(rawPath);
    if (!path) throw new KernelError("invalid", "that is not a path in the workspace");
    if (typeof content !== "string" || content.length > MAX_EDIT_CHARS)
      throw new KernelError(
        "invalid",
        `a file edited here holds ${MAX_EDIT_CHARS} characters at most`,
      );
    const current = s.workspace[path] ?? null;
    if (base !== undefined && base !== current)
      throw new KernelError(
        "conflict",
        `${path} changed since you opened it; read the new version and edit again`,
      );
    if (current !== null && current === blobHash(content)) return null;
    return this.writeFile(branch, actorId, path, content);
  }

  readFile(branch: string, path: string): string | undefined {
    const hash = this.state(branch).workspace[path];
    return hash === undefined ? undefined : this.store.get(hash);
  }

  checkpoint(branch: string, actorId: string, label: string): SessionEvent {
    const s = this.state(branch);
    const tree = treeHash(s.workspace);
    const checkpointId = shortId("cp", branch, s.seq + 1, tree);
    return this.emit(branch, actorId, {
      kind: "checkpoint.created",
      payload: { checkpointId, tree, label },
    });
  }

  fork(fromBranch: string, actorId: string, name: string, fromCheckpoint?: string): SessionEvent {
    const s = this.state(fromBranch);
    if (rankOf(s, actorId) < ROLE_RANK.contributor) {
      throw new KernelError("unauthorized", "forking requires contributor or above");
    }
    if (!/^[a-z0-9][a-z0-9._/-]{0,63}$/.test(name)) {
      throw new KernelError("invalid", "branch names are lowercase, alphanumerics plus ._/-");
    }
    let cp = fromCheckpoint
      ? s.checkpoints.find((c) => c.id === fromCheckpoint)
      : s.checkpoints[s.checkpoints.length - 1];
    if (!cp || (!fromCheckpoint && cp.seq !== s.seq)) {
      // Implicit checkpoint at the head so forks always start from a recorded tree.
      const ev = this.checkpoint(fromBranch, actorId, `fork:${name}`);
      cp = this.state(fromBranch).checkpoints.find((c) => c.eventId === ev.id);
    }
    if (!cp) throw new KernelError("not_found", "no checkpoint to fork from");
    this.log.fork(fromBranch, cp.eventId, name);
    this.states.set(name, fold(this.log.eventsOf(name)));
    const body: EventBody = {
      kind: "branch.created",
      payload: { branch: name, fromCheckpoint: cp.id, fromBranch },
    };
    this.emit(fromBranch, actorId, body);
    const ev = this.emit(name, actorId, body);
    // Carry presence: the forker is present on the new branch with the same role.
    const me = s.participants[actorId];
    if (me)
      this.emit(name, actorId, {
        kind: "participant.joined",
        payload: { actor: me.actor, role: me.role },
      });
    return ev;
  }

  merge(targetBranch: string, actorId: string, source: string): SessionEvent {
    const s = this.state(targetBranch);
    if (rankOf(s, actorId) < ROLE_RANK.driver) {
      throw new KernelError("unauthorized", "merging requires the driver or an owner");
    }
    if (!this.log.hasBranch(source))
      throw new KernelError("unknown_branch", `unknown branch ${source}`);
    const plan = planMerge(this.log, source, targetBranch, this.store);
    for (const [, content] of Object.entries(plan.merge.blobs)) this.store.put(content);
    return this.emit(targetBranch, actorId, {
      kind: "branch.merged",
      payload: {
        source,
        base: plan.base,
        tree: plan.merge.tree,
        conflicts: plan.merge.conflicts,
        carried: plan.carried,
      },
    });
  }

  note(branch: string, actorId: string, text: string): SessionEvent {
    this.requireParticipant(this.state(branch), actorId);
    return this.emit(branch, actorId, { kind: "note.posted", payload: { text } });
  }

  // ---- runner-facing ------------------------------------------------------------------

  turnStarted(branch: string, agentId: string): SessionEvent {
    const s = this.state(branch);
    return this.emit(branch, agentId, {
      kind: "agent.turn.started",
      payload: { turn: s.turn + 1, epoch: s.epoch + 1 },
    });
  }

  /** `usage` is what the call cost; omitted when the model did not count (ids stay stable). */
  modelCompleted(
    branch: string,
    agentId: string,
    text: string,
    toolCalls: ToolCall[],
    model: string,
    usage?: Usage,
    provider?: string,
    sources?: ConnectorRef[],
  ) {
    const s = this.state(branch);
    return this.emit(branch, agentId, {
      kind: "agent.model.completed",
      payload: {
        turn: s.turn,
        text,
        toolCalls,
        model,
        ...(usage ? { usage } : {}),
        // Whose API answered; left out when the model names none, so older ids stay stable.
        ...(provider ? { provider } : {}),
        // The personal connectors the call could read; left out when none.
        ...(sources?.length ? { sources: sources.slice(0, 20) } : {}),
      },
    });
  }

  toolRequested(branch: string, agentId: string, call: ToolCall): SessionEvent {
    const s = this.state(branch);
    return this.emit(branch, agentId, {
      kind: "agent.tool.requested",
      payload: { turn: s.turn, call },
    });
  }

  toolCompleted(branch: string, agentId: string, result: ToolResult): SessionEvent {
    const s = this.state(branch);
    return this.emit(branch, agentId, {
      kind: "agent.tool.completed",
      payload: { turn: s.turn, result },
    });
  }

  turnEnded(
    branch: string,
    agentId: string,
    reason: "done" | "interrupted" | "paused" | "cancelled" | "blocked" | "error",
    summary: string,
  ): SessionEvent {
    const s = this.state(branch);
    return this.emit(branch, agentId, {
      kind: "agent.turn.ended",
      payload: { turn: s.turn, reason, summary },
    });
  }

  /**
   * Returns the approval id if the call needs approval, else null. With `guard` (the guard held
   * the call, runner/guard.ts) the notice carries the guard's reason; the caller has already
   * set the call's risk to a class that asks (`guardedRisk`).
   */
  requestApproval(
    branch: string,
    agentId: string,
    call: ToolCall,
    guard?: GuardNote,
  ): string | null {
    const s = this.state(branch);
    if (!requiresApproval(s.policy.approvals, call.risk)) return null;
    const approvalId = shortId("apr", branch, s.seq + 1, call);
    // The notice carries the plan step it waits at, so the plan's row and the gate are one thing.
    const step = runningStep(s);
    this.emit(branch, agentId, {
      kind: "approval.requested",
      payload: {
        approvalId,
        call,
        ...(step ? { planId: step.planId, stepIndex: step.index } : {}),
        ...(guard ? { guard } : {}),
      },
    });
    return approvalId;
  }

  /**
   * Nobody answered an approval within the lifetime its workspace gives things that wait:
   * the log says it expired and the request is over, not approved. Null when the request is
   * not waiting any more (somebody answered first).
   */
  expireApproval(branch: string, approvalId: string, hours: number): SessionEvent | null {
    const a = this.state(branch).approvals[approvalId];
    if (a?.status !== "pending") return null;
    return this.emit(branch, EXPIRY, { kind: "approval.expired", payload: { approvalId, hours } });
  }

  /** The same for a plan nobody rated or decided; null when it is not waiting any more. */
  expirePlan(branch: string, planId: string, hours: number): SessionEvent | null {
    const p = this.state(branch).plans[planId];
    if (p?.status !== "proposed") return null;
    return this.emit(branch, EXPIRY, { kind: "plan.expired", payload: { planId, hours } });
  }

  // ---- the workspace firewall (written by the runner for the agent's tools) -------------

  /** The firewall refused an outbound call of a tool; the stream words the step as refused. */
  recordEgressRefused(
    branch: string,
    agentId: string,
    refusal: { callId: string; host: string; code: EgressRefusalCode; reason: string },
  ): SessionEvent {
    return this.emit(branch, agentId, {
      kind: "egress.refused",
      payload: {
        callId: refusal.callId,
        host: refusal.host.slice(0, 260),
        code: refusal.code,
        reason: refusal.reason.slice(0, 400),
      },
    });
  }

  /** A tool reached a host; recorded once per branch. Null when the branch already has it. */
  recordEgressReached(branch: string, agentId: string, host: string): SessionEvent | null {
    if (this.state(branch).egress.reached.includes(host)) return null;
    return this.emit(branch, agentId, {
      kind: "egress.reached",
      payload: { host: host.slice(0, 260) },
    });
  }

  // ---- connectors (written by the session host, docs/24_connectors.md) -----------------

  /** Which personal connectors are set aside now, and the sentence the stream shows for the change. */
  connectorsChanged(
    branch: string,
    aside: { connector: ConnectorRef; because: string[] }[],
    text: string,
  ): SessionEvent {
    return this.emit(branch, "system", {
      kind: "connectors.changed",
      payload: { aside: aside.slice(0, 50), text: text.slice(0, 600) },
    });
  }

  // ---- fleet-facing (written by a project host, never by a participant) ---------------

  applyProjectDirective(
    branch: string,
    projectId: string,
    projectDirectiveId: string,
    author: string,
    input: DirectiveInput,
  ): SessionEvent {
    const directiveId = shortId(
      "dir",
      "project",
      projectDirectiveId,
      this.state(branch).sessionId,
      branch,
    );
    return this.emit(branch, "system", {
      kind: "project.directive.applied",
      payload: { directiveId, projectDirectiveId, projectId, author, input },
    });
  }

  withdrawProjectDirective(branch: string, directiveId: string): SessionEvent | null {
    if (!this.state(branch).directives[directiveId]) return null;
    return this.emit(branch, "system", {
      kind: "project.directive.withdrawn",
      payload: { directiveId },
    });
  }

  recordBlockedWrite(
    branch: string,
    agentId: string,
    path: string,
    holderSessionId: string,
    claimId: string,
  ) {
    return this.emit(branch, agentId, {
      kind: "workspace.blocked",
      payload: { path, holderSessionId, claimId },
    });
  }

  mirrorContention(
    branch: string,
    contentionId: string,
    kind: "claim" | "path-overlap" | "merge-conflict",
    sessionIds: string[],
    resource: string,
    resolved: boolean,
  ): SessionEvent {
    return this.emit(branch, "system", {
      kind: "fleet.contention.mirrored",
      payload: { contentionId, kind, sessionIds, resource, resolved },
    });
  }

  // ---- internals ----------------------------------------------------------------------

  private requireParticipant(s: SessionState, actorId: string): void {
    if (!s.participants[actorId]) {
      throw new KernelError("unauthorized", `${actorId} is not a participant on ${s.branch}`);
    }
  }

  private requirePlan(s: SessionState, planId: string): PlanRecord {
    const p = s.plans[planId];
    if (!p) throw new KernelError("not_found", `unknown plan ${planId}`);
    return p;
  }

  private emit(branch: string, actor: string, body: EventBody): SessionEvent {
    const prev = this.states.get(branch) ?? fold(this.log.eventsOf(branch));
    const event = this.log.append(branch, actor, body);
    const next = reduce(prev, event);
    this.states.set(branch, next);
    for (const fn of this.listeners) fn(event, next);
    return event;
  }
}
