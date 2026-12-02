/**
 * ProjectHost: the authoritative actor for one project. It owns the ledger, every session
 * host in the project, the guard each runner uses, and the fan-out of project events to
 * subscribers. Sessions report status at turn boundaries; the host detects fleet contentions
 * after every change and mirrors them into the sessions involved.
 */
import {
  activePathsOf,
  type ClaimMode,
  type DetectedContention,
  detectFleetContentions,
  type FleetContention,
  fleetBrief,
  Project,
  type ProjectEvent,
  type ProjectPolicy,
  type ProjectState,
  propagateDirective,
  type Resource,
  renderFleetContext,
  type SerializedLedger,
  syncDirectives,
  welcomeBrief,
  welcomeInputOf,
  withdrawPropagated,
} from "@henosis/fleet";
import {
  activePlan,
  planActualTokens,
  type SerializedLog,
  type SessionState,
} from "@henosis/kernel";
import { isPrivateEntry, type MemoryStore, PRIVATE_TAG } from "@henosis/memory";
import {
  type Actor,
  MAIN_BRANCH,
  type SessionEvent,
  SessionPolicy,
  type SessionPolicyPatch,
} from "@henosis/protocol";
import type {
  DeskAccess,
  Firewall,
  MemoryAccess,
  Model,
  SkillAccess,
  ToolRegistry,
  WorkspaceGuard,
} from "@henosis/runner";
import type { SessionConnectors } from "./connectors.js";
import { SessionHost } from "./host.js";
import { redactEvent, redactEvents, redactState, type Sight } from "./privacy.js";
import { FileStore, type LiveStore, LogWriter } from "./store/index.js";

/** The reader a `session.briefed` names for the agent's standing brief (the runner's agent id). */
export const AGENT_READER = "agent";
/**
 * The session events that change what the project's board shows of a session between turn
 * ends: an approval asked or settled, a plan proposed, rated or decided, and a model call
 * (its tokens). Each posts the session's report to the ledger.
 */
const REPORTED_ON: ReadonlySet<string> = new Set([
  "approval.requested",
  "approval.voted",
  "plan.proposed",
  "plan.rated",
  "plan.decided",
  "agent.model.completed",
]);

/** What the agent is told when it is alone in the project (the fleet tool says the same). */
export const NO_OTHER_AGENTS = "no other agents in this project";

export interface ProjectSubscriber {
  userId: string | null;
  send(
    msg:
      | { type: "project.snapshot"; projectId: string; events: ProjectEvent[] }
      | { type: "project.event"; event: ProjectEvent }
      | { type: "fleet.brief"; markdown: string }
      | { type: "error"; message: string },
  ): void;
}

export interface ProjectHostOptions {
  /** The store root; blobs live under it in every edition. */
  root: string;
  /** Where the ledger and the session logs are read and flushed; a `FileStore` on `root` when absent. */
  store?: LiveStore | undefined;
  projectId: string;
  orgId: string;
  teamId: string;
  name: string;
  model: Model;
  /**
   * The model for one session, where it depends on the session (its owner's profile, on a
   * server whose workspaces bring their own keys); `model` when absent.
   */
  modelFor?: ((sessionId: string) => Model) | undefined;
  tools: ToolRegistry;
  policy?: ProjectPolicy;
  sessionPolicy: SessionPolicy;
  log?: (line: string) => void;
  /** The organisation's shared memory (one store per org, shared across its projects). */
  memory?: MemoryStore | undefined;
  /** The workspace's firewall and guard setting (network.ts); without one nothing outside is reachable. */
  firewall?: Firewall | undefined;
  /** The workspace's skills as one session's agent reaches them (docs/22_skills.md). */
  skills?: ((sessionId: string) => SkillAccess) | undefined;
  /** The workspace's connectors as one session may use them (docs/24_connectors.md). */
  connectors?: (() => SessionConnectors) | undefined;
  /**
   * Private sessions (privacy.ts): how much of a session a person may read. Absent, every
   * session is read whole. The ledger a subscriber is sent, and what one agent is told of the
   * others, are cut by it.
   */
  sight?: ((userId: string | null, sessionId: string) => Sight) | undefined;
  /** Whether a session is private: its agent's memory writes are then its owner's alone. */
  isPrivate?: ((sessionId: string) => boolean) | undefined;
  /** What a session's agent may ask of the desk (desk.ts): the record, and a named person. */
  desk?: ((sessionId: string) => DeskAccess) | undefined;
}

export class ProjectHost {
  readonly project: Project;
  readonly projectId: string;
  readonly hosts = new Map<string, SessionHost>();
  private readonly subscribers = new Set<ProjectSubscriber>();
  private readonly attachListeners: ((sessionId: string, host: SessionHost) => void)[] = [];
  private readonly store: LiveStore;
  private readonly writer: LogWriter;
  private flushTimer: NodeJS.Timeout | null = null;
  private detecting = false;
  /** The last report posted per session, so the same report is not posted twice. */
  private readonly reported = new Map<string, string>();

  constructor(private readonly opts: ProjectHostOptions) {
    this.projectId = opts.projectId;
    this.store = opts.store ?? new FileStore(opts.root);
    const existing = this.store.readLog("ledger", opts.projectId) as SerializedLedger | null;
    this.writer = new LogWriter(this.store, "ledger", opts.projectId, existing);
    this.project = existing
      ? Project.fromSerialized(existing)
      : Project.create(
          opts.projectId,
          opts.orgId,
          opts.teamId,
          opts.name,
          opts.policy ?? { autoClaimOnWrite: true, claimTtlTurns: 0 },
        );
    this.project.onEvent((e) => this.onProjectEvent(e));
    this.flush();
    // Reopen every session registered in this project that still has a log in the store.
    for (const id of this.store.listLogs("session")) {
      const log = this.store.readLog("session", id) as SerializedLog | null;
      const created = log?.events[MAIN_BRANCH]?.[0];
      if (created?.kind === "session.created" && created.payload.projectId === opts.projectId)
        this.session(id);
    }
  }

  state(): ProjectState {
    return this.project.state();
  }

  /** The policy every new session in this project is created with (settings-page reads it). */
  sessionPolicy(): SessionPolicy {
    return this.opts.sessionPolicy;
  }

  sessionStates(): Record<string, SessionState> {
    const out: Record<string, SessionState> = {};
    for (const [id, h] of this.hosts) out[id] = h.session.state();
    return out;
  }

  /** Get or create a session host in this project; `policy` lays the creator's choices over the default. */
  session(
    sessionId: string,
    create?: {
      title: string;
      ownerId: string | null;
      /** The owner's name for the welcome brief when the ledger does not know them yet. */
      ownerName?: string | undefined;
      policy?: SessionPolicyPatch | undefined;
    },
  ): SessionHost {
    let h = this.hosts.get(sessionId);
    if (h) return h;
    let made = false;
    const base = {
      root: this.opts.root,
      store: this.store,
      sessionId,
      model: this.opts.modelFor?.(sessionId) ?? this.opts.model,
      tools: this.opts.tools,
      guard: this.guardFor(sessionId),
      memory: this.memoryFor(sessionId),
      firewall: this.opts.firewall,
      skills: this.opts.skills?.(sessionId),
      connectors: this.opts.connectors?.(),
      desk: this.opts.desk?.(sessionId),
      onBriefed: (actorId: string, atSeq: number, markdown: string) => {
        if (this.project.state().sessions[sessionId])
          this.project.briefed(sessionId, actorId, "handoff", atSeq, markdown);
      },
    };
    const withLog = this.opts.log ? { ...base, log: this.opts.log } : base;
    try {
      h = new SessionHost(withLog);
    } catch (err) {
      if (!create) throw err;
      const patch = Object.fromEntries(
        Object.entries(create.policy ?? {}).filter(([, v]) => v !== undefined),
      );
      // The agent is named after its owner, as the stream names it ("Ana's agent").
      const ownerName =
        create.ownerName ??
        (create.ownerId ? this.project.state().members[create.ownerId]?.name : undefined);
      made = true;
      h = new SessionHost({
        ...withLog,
        ...(ownerName
          ? { agent: { id: AGENT_READER, kind: "agent" as const, name: `${ownerName}'s agent` } }
          : {}),
        create: {
          title: create.title,
          policy: SessionPolicy.parse({ ...this.opts.sessionPolicy, ...patch }),
          projectId: this.projectId,
          ownerId: create.ownerId,
        },
      });
    }
    this.hosts.set(sessionId, h);
    const st = h.session.state();
    if (!this.project.state().sessions[sessionId]) {
      this.project.registerSession(sessionId, st.ownerId ?? create?.ownerId ?? "unknown", st.title);
      // The standing brief the agent joins with (welcome-agent): the circle, its crew, the
      // manners, what is in its context, and what the other agents hold and do. Written by the
      // system from the ledger, recorded once at registration, so "What it was told" is in the
      // ledger and replays; the runner reads it on the agent's first turn (`context()` below).
      this.project.briefed(
        sessionId,
        AGENT_READER,
        "fleet",
        st.seq,
        this.welcomeFor(sessionId, create?.ownerName),
      );
    }
    syncDirectives(this.project.state(), sessionId, h.session);
    h.session.onEvent((e) => this.onSessionEvent(sessionId, e));
    for (const fn of this.attachListeners) fn(sessionId, h);
    // A new session's agent joins now, once, with everyone who listens already listening.
    if (made) h.seatAgent();
    return h;
  }

  /**
   * The welcome brief for a session, as the model reads it: the ledger's facts plus the
   * fleet context of the moment, then the team memory in its scope.
   */
  welcomeFor(sessionId: string, ownerName?: string): string {
    const h = this.hosts.get(sessionId);
    const st = h?.session.state();
    const policy = st?.policy ?? this.opts.sessionPolicy;
    const input = welcomeInputOf(this.fleetView(sessionId), sessionId, {
      policy,
      branch: st?.branch ?? MAIN_BRANCH,
      freshWorkspace: !st || Object.keys(st.workspace).length === 0,
      memoryContext: this.memoryFor(sessionId)?.context() ?? "",
    });
    if (ownerName && input.agent.ownerName === (st?.ownerId ?? "")) {
      input.agent.ownerName = ownerName;
      const owner = input.people.find((p) => p.owner);
      if (owner) owner.name = ownerName;
    }
    const brief = welcomeBrief(input);
    const fleet = renderFleetContext(this.fleetView(sessionId), sessionId) || NO_OTHER_AGENTS;
    return `${brief.markdown}\n## Other agents\n${fleet}\n`;
  }

  closeSession(sessionId: string): void {
    const h = this.hosts.get(sessionId);
    if (!h) return;
    h.close();
    this.hosts.delete(sessionId);
    if (this.project.state().sessions[sessionId]?.open) this.project.closeSession(sessionId);
  }

  /** Called for every session host this project creates or reopens, including on construction. */
  onSessionAttached(fn: (sessionId: string, host: SessionHost) => void): void {
    this.attachListeners.push(fn);
    for (const [id, h] of this.hosts) fn(id, h);
  }

  subscribe(sub: ProjectSubscriber): void {
    this.subscribers.add(sub);
    this.snapshot(sub);
  }

  /** The ledger as one subscriber may read it (privacy.ts). */
  private snapshot(sub: ProjectSubscriber): void {
    const sight = this.opts.sight;
    const events = this.project.events();
    sub.send({
      type: "project.snapshot",
      projectId: this.projectId,
      events: sight
        ? redactEvents(events, this.project.state(), (id) => sight(sub.userId, id))
        : events,
    });
  }

  /** What people may read of a session changed: every subscriber is sent the ledger again. */
  resend(): void {
    for (const s of this.subscribers) this.snapshot(s);
  }

  /** The ledger as one person may read it. */
  stateFor(userId: string | null): ProjectState {
    const sight = this.opts.sight;
    return sight ? redactState(this.project.state(), (id) => sight(userId, id)) : this.state();
  }

  /** The ledger as one session's agent is told of it: no private session but its own. */
  fleetView(sessionId: string): ProjectState {
    const isPrivate = this.opts.isPrivate;
    if (!isPrivate) return this.project.state();
    return redactState(this.project.state(), (id) =>
      id === sessionId || !isPrivate(id) ? "all" : "none",
    );
  }

  unsubscribe(sub: ProjectSubscriber): void {
    this.subscribers.delete(sub);
  }

  /** The fleet brief; with `userId`, as that person may read it (private sessions left out). */
  brief(sinceSeq?: number, userId?: string | null): string {
    const sight = userId === undefined ? undefined : this.opts.sight;
    const sessions = this.sessionStates();
    if (sight)
      for (const id of Object.keys(sessions))
        if (sight(userId ?? null, id) !== "all") delete sessions[id];
    const opts = sinceSeq === undefined ? { sessions } : { sessions, sinceSeq };
    return fleetBrief(sight ? this.stateFor(userId ?? null) : this.project.state(), opts);
  }

  /** A human claims on behalf of a session they own (or a lead on behalf of anyone). */
  claimFor(userId: string, sessionId: string, resource: Resource, mode: ClaimMode, reason: string) {
    const ss = this.project.state().sessions[sessionId];
    if (!ss) throw new Error(`unknown session ${sessionId}`);
    if (ss.ownerId !== userId && this.project.rankOf(userId) < 2)
      throw new Error("only the session owner or a lead claims for a session");
    return this.project.claim(sessionId, resource, mode, reason);
  }

  releaseFor(userId: string, sessionId: string, claimId: string) {
    const ss = this.project.state().sessions[sessionId];
    if (!ss) throw new Error(`unknown session ${sessionId}`);
    if (ss.ownerId !== userId && this.project.rankOf(userId) < 2)
      throw new Error("only the session owner or a lead releases for a session");
    return this.project.release(sessionId, claimId);
  }

  close(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const h of this.hosts.values()) h.close();
    this.flush();
  }

  flush(): void {
    this.writer.flush(this.project.ledger.serialize());
  }

  // ---- internals ---------------------------------------------------------------------

  private guardFor(sessionId: string): WorkspaceGuard {
    const project = this.project;
    const host = this;
    return {
      checkWrite(path) {
        const v = project.checkWrite(sessionId, path);
        if (v.ok) {
          if (project.state().policy.autoClaimOnWrite && project.state().sessions[sessionId]) {
            const held = Object.values(project.state().claims).some(
              (c) =>
                c.status === "active" &&
                c.sessionId === sessionId &&
                c.resource.type === "path" &&
                (c.resource.pattern === path ||
                  path.startsWith(
                    c.resource.pattern.endsWith("/")
                      ? c.resource.pattern
                      : `${c.resource.pattern}/`,
                  )),
            );
            if (!held)
              project.claim(
                sessionId,
                { type: "path", pattern: path },
                "exclusive",
                "auto-claim on write",
              );
          }
          return { ok: true };
        }
        project.recordViolation(sessionId, path, v.holder.id);
        return {
          ok: false,
          holderSessionId: v.holder.sessionId,
          holderOwner: project.state().members[v.holder.ownerId]?.name ?? v.holder.ownerId,
          claimId: v.holder.id,
        };
      },
      claim(resource, mode, reason) {
        const v = project.claim(sessionId, resource, mode, reason);
        const detail = v.granted
          ? `${reason || "no reason given"}`
          : `held by ${v.holders.map((h) => `${project.state().members[h.ownerId]?.name ?? h.ownerId}'s session (${h.reason || "no reason"})`).join(", ")}; contention ${v.contentionId} opened for the lead`;
        return { granted: v.granted, claimId: v.claimId, detail };
      },
      release(claimId) {
        project.release(sessionId, claimId);
        return `released ${claimId}`;
      },
      context() {
        // Turn 0 reads the welcome brief the ledger recorded, so what the agent was told and
        // what "What it was told" shows are one text; after that, the live fleet context.
        const st = host.hosts.get(sessionId)?.session.state();
        if (st && st.turns.length === 0) {
          const told = project
            .state()
            .sessions[sessionId]?.briefs.find(
              (b) => b.kind === "fleet" && b.reader === AGENT_READER,
            );
          if (told) return told.brief;
        }
        return renderFleetContext(host.fleetView(sessionId), sessionId);
      },
      reportStatus() {
        host.report(sessionId);
        project.expireStale();
      },
    };
  }

  /**
   * Post what a session is doing to the ledger: at every turn's end (the runner asks), and in
   * between whenever what the board shows of it changed (`REPORTED_ON`), so a session that
   * waits on an approval or a rating is not shown as it was a turn ago. Nothing is posted
   * when nothing it would say has changed.
   */
  private report(sessionId: string): void {
    const h = this.hosts.get(sessionId);
    const known = this.project.state().sessions[sessionId];
    if (!h || !known) return;
    const st = h.session.state();
    const last = st.turns[st.turns.length - 1];
    const plan = activePlan(st);
    const next = {
      sessionId,
      status: st.status,
      goal: st.intent.goal?.text ?? null,
      turn: st.turn,
      // While a turn is open the last turn's summary is about something that is over.
      summary: st.currentTurn ? "" : (last?.summary ?? ""),
      activePaths: activePathsOf(st),
      pendingApprovals: Object.values(st.approvals).filter((a) => a.status === "pending").length,
      usage: st.usage,
      budget: st.policy.tokenBudget ?? null,
      ...(plan
        ? {
            plan: {
              status: plan.status,
              estTokens: plan.estTokens,
              actualTokens: planActualTokens(plan),
            },
          }
        : {}),
    };
    const was = this.reported.get(sessionId);
    const now = JSON.stringify(next);
    if (was === now) return;
    this.reported.set(sessionId, now);
    this.project.reportStatus(next);
  }

  /** Attributed, scoped access to the org memory for one session. */
  private memoryFor(sessionId: string): MemoryAccess | undefined {
    const store = this.opts.memory;
    if (!store) return undefined;
    const scope = { orgId: this.opts.orgId, teamId: this.opts.teamId, projectId: this.projectId };
    const attribution = () => {
      const owner =
        this.project.state().sessions[sessionId]?.ownerId ??
        this.hosts.get(sessionId)?.session.state().ownerId ??
        "unknown";
      const name = this.project.state().members[owner]?.name;
      return { userId: owner, ...(name ? { userName: name } : {}), agentId: "agent", sessionId };
    };
    return {
      remember: (input) => {
        const r = store.remember({
          scope: input.path ? { ...scope, path: input.path } : scope,
          kind: input.kind ?? "fact",
          key: input.key ?? null,
          content: input.content,
          // What a private session's agent remembers is its owner's private memory.
          tags: this.opts.isPrivate?.(sessionId)
            ? [...new Set([...(input.tags ?? []), PRIVATE_TAG])]
            : (input.tags ?? []),
          evidence: input.evidence ?? [],
          attribution: attribution(),
        });
        return r.conflictId
          ? `remembered ${r.entry.id}; it conflicts with another engineer's entry on [${r.entry.key}] (conflict ${r.conflictId}); a lead will resolve`
          : `remembered ${r.entry.id}${r.superseded.length ? ` (supersedes ${r.superseded.join(", ")})` : ""} as ${attribution().userName ?? attribution().userId}`;
      },
      recall: (query) => {
        // A person's private entries answer only in that person's own sessions.
        const owner = attribution().userId;
        const hits = store
          .recall(scope, query, 50)
          .filter((e) => !isPrivateEntry(e) || e.attribution.userId === owner)
          .slice(0, 10);
        if (!hits.length) return `nothing in team memory matches "${query}"`;
        const output = hits
          .map(
            (e) =>
              `- ${e.key ? `[${e.key}] ` : ""}${e.content.split("\n")[0]} (${e.attribution.userName ?? e.attribution.userId}${isPrivateEntry(e) ? ", private" : ""}${e.attribution.sessionId ? `, session ${e.attribution.sessionId}` : ""}${e.attribution.commitSha ? `, commit ${e.attribution.commitSha.slice(0, 7)}` : ""})`,
          )
          .join("\n");
        // The guard is told whose private data the answer holds (runner/guard.ts).
        const sources = [
          ...new Set(
            hits
              .filter(isPrivateEntry)
              .map((e) => `${e.attribution.userName ?? e.attribution.userId}'s private memory`),
          ),
        ];
        return sources.length ? { output, private: sources } : output;
      },
      context: () => store.contextFor(scope, sessionId),
    };
  }

  private onProjectEvent(e: ProjectEvent): void {
    const sight = this.opts.sight;
    for (const s of this.subscribers) {
      const event = sight ? redactEvent(e, this.project.state(), (id) => sight(s.userId, id)) : e;
      if (event) s.send({ type: "project.event", event });
    }
    this.scheduleFlush();
    const st = this.project.state();
    if (e.kind === "project.directive.submitted") {
      const d = st.directives[e.payload.directiveId];
      if (d) for (const [id, h] of this.hosts) propagateDirective(st, d, id, h.session);
    }
    if (e.kind === "project.directive.withdrawn") {
      const d = st.directives[e.payload.directiveId];
      if (d) for (const h of this.hosts.values()) withdrawPropagated(d, h.session);
    }
    if (e.kind === "fleet.contention.opened" || e.kind === "fleet.contention.resolved") {
      const c = st.contentions[e.payload.contentionId];
      if (c) this.mirror(c);
    }
    if (e.kind === "session.status.reported" || e.kind === "claim.granted") this.detect();
  }

  private onSessionEvent(sessionId: string, e: SessionEvent): void {
    if (e.kind === "branch.merged" && e.payload.conflicts.length) this.detect();
    if (e.kind === "participant.joined" && e.payload.actor.kind === "human") {
      const st = this.project.state();
      if (!st.members[e.payload.actor.id])
        this.project.join(e.payload.actor.id, e.payload.actor.name, "member");
    }
    // The board reads the ledger: tell it when a session starts to wait, or stops.
    if (e.branch === MAIN_BRANCH && REPORTED_ON.has(e.kind)) this.report(sessionId);
  }

  private detect(): void {
    if (this.detecting) return;
    this.detecting = true;
    try {
      const found: DetectedContention[] = detectFleetContentions(
        this.project.state(),
        this.sessionStates(),
      );
      for (const f of found)
        this.project.openContention(f.kind, f.sessionIds, f.resource, f.detail);
    } finally {
      this.detecting = false;
    }
  }

  private mirror(c: FleetContention): void {
    for (const id of c.sessionIds) {
      const h = this.hosts.get(id);
      if (!h) continue;
      for (const branch of h.session.branches()) {
        const existing = h.session.state(branch).fleetContentions[c.id];
        if (existing && existing.resolved === c.resolved) continue;
        h.session.mirrorContention(branch, c.id, c.kind, c.sessionIds, c.resource, c.resolved);
      }
    }
  }

  private scheduleFlush(): void {
    // The store is told an event waits for the flush: nobody hears of it before it is stored.
    this.writer.touch();
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 20);
  }
}

export type { Actor };
