/**
 * ProjectHost: the authoritative actor for one project. It owns the ledger, the session hosts
 * of the project, the guard each runner uses, and the fan-out of project events to
 * subscribers. Sessions report status at turn boundaries; the host detects fleet contentions
 * after every change and mirrors them into the sessions involved.
 *
 * Sessions are hosted when they are needed. Opening a project reads its ledger, which names
 * its sessions, and hosts only the ones that are live (working, or waiting on a person). A
 * session at rest is hosted when someone reads or writes it (`session()`), and its host is
 * closed again once it has been at rest and untouched for `sessionIdleMs`. Its log is in the
 * store the whole time, so nothing is lost and a client sees the same events either way.
 *
 * A session holds files only while it is live. When it comes to rest its claims are released;
 * a session that goes quiet for `claimIdleMs` loses them (`claim.expired`); a contention is
 * open only while two of its sessions are live.
 */
import {
  activePathsOf,
  type ClaimMode,
  type DetectedContention,
  detectFleetContentions,
  type FleetContention,
  fleetBrief,
  foldProject,
  Project,
  type ProjectEvent,
  type ProjectPolicy,
  type ProjectState,
  phaseOf,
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
  Session,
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
import {
  factsOfState,
  type ProjectSummary,
  restedByReport,
  storedState,
  summarise,
} from "./summaries.js";

/** How long a session at rest stays hosted after it was last touched: ten minutes. */
export const SESSION_IDLE_MS = 10 * 60_000;
/** How long a claim lasts while its session says nothing: one hour. */
export const CLAIM_IDLE_MS = 60 * 60_000;
/** The note on a contention the system closed because nobody was left to decide it. */
export const SETTLED_NOTE = "One of the sessions came to rest, so nothing is left to decide.";
/** How many leftover claims, and how many leftover contentions, one look of the sweep clears. */
export const LEFTOVERS_PER_SWEEP = 200;

/**
 * The session hosts of a project, by session id. Reading one marks it as touched, which is
 * what keeps a host that is being used from being closed as idle.
 */
export class HostMap extends Map<string, SessionHost> {
  readonly touched = new Map<string, number>();
  constructor(private readonly clock: () => number = () => Date.now()) {
    super();
  }
  override get(id: string): SessionHost | undefined {
    const h = super.get(id);
    if (h) this.touched.set(id, this.clock());
    return h;
  }
  /** The host without marking it touched (the sweep's own look). */
  peek(id: string): SessionHost | undefined {
    return super.get(id);
  }
  override set(id: string, h: SessionHost): this {
    this.touched.set(id, this.clock());
    return super.set(id, h);
  }
  override delete(id: string): boolean {
    this.touched.delete(id);
    return super.delete(id);
  }
}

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

/**
 * The ledger as a subscriber is first sent it. Without a window: every event. With one
 * (`project.subscribe` with `tail`): `state` is the ledger folded up to `fromSeq - 1`, as the
 * person may read it, and `events` are the ones from `fromSeq` on; folding them onto `state`
 * gives what folding the whole ledger gives. Older events are fetched by page
 * (`GET /api/projects/:id/events?before=<seq>`).
 */
export type ProjectSnapshot = {
  type: "project.snapshot";
  projectId: string;
  events: ProjectEvent[];
  state?: ProjectState;
  fromSeq?: number;
};

export interface ProjectSubscriber {
  userId: string | null;
  /** How many of the latest events the first snapshot carries; absent, the whole ledger. */
  tail?: number | undefined;
  send(
    msg:
      | ProjectSnapshot
      | { type: "project.event"; event: ProjectEvent }
      | { type: "fleet.brief"; markdown: string }
      | { type: "error"; message: string },
  ): void;
  /** The same message already written out, for an event every subscriber reads whole. */
  sendRaw?: ((text: string) => void) | undefined;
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
  /** How long a session at rest stays hosted after it was last touched; `SESSION_IDLE_MS` when absent. */
  sessionIdleMs?: number | undefined;
  /** How long a claim lasts while its session says nothing; `CLAIM_IDLE_MS` when absent. 0: never expires. */
  claimIdleMs?: number | undefined;
  /** The clock the idle times are measured on; the wall clock when absent. */
  now?: (() => number) | undefined;
  /** Sessions a kept summary lists as live: hosted when the project opens, whatever the ledger says. */
  liveHint?: readonly string[] | undefined;
  /** Told when the project's summary changed (summaries.ts), so the server can keep it. */
  onSummary?: ((summary: ProjectSummary) => void) | undefined;
}

export class ProjectHost {
  readonly project: Project;
  readonly projectId: string;
  readonly hosts: HostMap;
  private readonly subscribers = new Set<ProjectSubscriber>();
  private readonly attachListeners: ((sessionId: string, host: SessionHost) => void)[] = [];
  private readonly store: LiveStore;
  private readonly writer: LogWriter;
  private flushTimer: NodeJS.Timeout | null = null;
  private detecting = false;
  /** The last report posted per session, so the same report is not posted twice. */
  private readonly reported = new Map<string, string>();
  private readonly now: () => number;
  /** When each session last said anything, for the life of a claim; a session not listed went quiet before this host opened. */
  private readonly spoke = new Map<string, number>();
  /** When each claim was granted, for the claims granted while this host has been open. */
  private readonly claimedAt = new Map<string, number>();
  /** The contentions opened while this host has been open. */
  private readonly contendedHere = new Set<string>();
  private readonly closedTimes = new Map<string, number>();
  private readonly openedAt: number;
  /** Hosts closed as idle. One that is spoken through again is taken back (`adopt`). */
  private readonly evicted = new WeakSet<SessionHost>();
  private summaryCache: ProjectSummary | null = null;
  private summaryTimer: NodeJS.Timeout | null = null;
  private settling = false;

  constructor(private readonly opts: ProjectHostOptions) {
    this.projectId = opts.projectId;
    this.now = opts.now ?? (() => Date.now());
    this.openedAt = this.now();
    this.hosts = new HostMap(this.now);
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
    // The ledger names this project's sessions; no other log is read to find them. Only the
    // live ones are hosted now: a turn that was cut short resumes, a session that waits on a
    // person is there for the people it waits on. The ledger says which sessions finished;
    // the rest are looked at in the store, once, and hosted if they turn out to be live.
    const hinted = new Set(opts.liveHint ?? []);
    for (const ss of Object.values(this.project.state().sessions)) {
      if (!ss.open) continue;
      if (!hinted.has(ss.sessionId) && restedByReport(ss.report)) continue;
      const st = storedState(this.store, ss.sessionId);
      if (!st || phaseOf(st) === "rested") continue;
      try {
        this.session(ss.sessionId);
      } catch (err) {
        opts.log?.(
          `project ${opts.projectId}: session ${ss.sessionId} was not opened: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** The id of every session registered in this project, hosted or not. */
  sessionIds(): string[] {
    return Object.keys(this.project.state().sessions);
  }

  /**
   * A session's state on the main branch for a read: the host's when it is hosted, else folded
   * from the store without hosting it. Null when the session has no log.
   */
  peekState(sessionId: string): SessionState | null {
    return this.hosts.peek(sessionId)?.session.state() ?? storedState(this.store, sessionId);
  }

  /**
   * A session's host for someone who reads or writes it: the one it has, or one opened now
   * when the session is registered here. Undefined for a session this project does not have.
   */
  open(sessionId: string): SessionHost | undefined {
    const h = this.hosts.get(sessionId);
    if (h) return h;
    if (!this.project.state().sessions[sessionId]) return undefined;
    try {
      return this.session(sessionId);
    } catch {
      return undefined;
    }
  }

  /**
   * A session for a read that needs its events: the hosted one, or one loaded from the store
   * for this read alone (it is not kept, and nothing must be written through it).
   */
  reader(sessionId: string): Session | null {
    const h = this.hosts.peek(sessionId);
    if (h) return h.session;
    try {
      const log = this.store.readLog("session", sessionId) as SerializedLog | null;
      return log ? Session.fromSerialized(log) : null;
    } catch {
      return null;
    }
  }

  /** Whether a session is live: hosted, and working or waiting on a person. */
  isLive(sessionId: string): boolean {
    const h = this.hosts.peek(sessionId);
    return h !== undefined && !h.resting();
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
    // A contention opened or resolved while this session was not hosted is told to it now.
    for (const c of Object.values(this.project.state().contentions))
      if (c.sessionIds.includes(sessionId) && (!c.resolved || this.knows(h, c.id))) this.mirror(c);
    const opened = h;
    h.session.onEvent((e) => {
      this.adopt(sessionId, opened);
      this.onSessionEvent(sessionId, e);
    });
    for (const fn of this.attachListeners) fn(sessionId, h);
    this.touchSummary();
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
    const h = this.hosts.peek(sessionId);
    if (h) {
      h.close();
      this.hosts.delete(sessionId);
    }
    this.spoke.delete(sessionId);
    if (this.project.state().sessions[sessionId]?.open) {
      this.project.closeSession(sessionId);
      // Closing let its claims go: whoever waited on them is told, and what it contended is over.
      this.afterRelease(
        Object.values(this.project.state().claims).filter((c) => c.sessionId === sessionId),
        sessionId,
      );
    }
    this.touchSummary();
  }

  /** Whether a session's own log already holds a contention (so a resolution is worth telling). */
  private knows(h: SessionHost, contentionId: string): boolean {
    return h.session.branches().some((b) => h.session.state(b).fleetContentions[contentionId]);
  }

  /**
   * A host that was closed as idle and is spoken through again (someone kept a reference
   * across its closing) is taken back, so what it writes is the session's one log. Where a
   * newer host has already opened the session, the old one must not be used: said in the log.
   */
  private adopt(sessionId: string, h: SessionHost): void {
    if (!this.evicted.has(h)) return;
    const current = this.hosts.peek(sessionId);
    if (current === h) return;
    if (current) {
      this.opts.log?.(
        `project ${this.projectId}: a closed host of session ${sessionId} was used after the session was opened again`,
      );
      return;
    }
    this.evicted.delete(h);
    h.revive();
    this.hosts.set(sessionId, h);
  }

  // ---- rest, claims and idle hosts ------------------------------------------------------

  /**
   * A session came to the end of a turn (or was looked at by the sweep): when it is at rest it
   * lets go of every file it holds, the contentions it was the last live party of are closed,
   * and a session that was refused one of those files is woken.
   */
  settle(sessionId: string): void {
    const h = this.hosts.peek(sessionId);
    if (h && !h.resting()) return;
    const freed = this.project.releaseAll(sessionId);
    this.afterRelease(freed, sessionId);
  }

  /**
   * A claim left over from before this host opened, whose session is not live: nobody is
   * working under it, so it stands in nobody's way.
   */
  private leftover(claim: { id: string; sessionId: string }): boolean {
    return !this.claimedAt.has(claim.id) && !this.isLive(claim.sessionId);
  }

  /**
   * Claims were let go, and perhaps a session came to rest (`rested`). A contention is closed
   * when nothing is left to decide in it: the session that came to rest was one of its
   * parties, or the file it was about is held by none of them any more.
   */
  private afterRelease(
    freed: readonly { id: string }[],
    rested?: string,
    atMost = Number.POSITIVE_INFINITY,
  ): void {
    if (this.settling) return;
    this.settling = true;
    let settled = 0;
    try {
      this.project.settleContentions(
        (c) =>
          settled < atMost &&
          ((rested !== undefined && c.sessionIds.includes(rested)) || this.project.claimFree(c)) &&
          ++settled > 0,
        SETTLED_NOTE,
      );
    } finally {
      this.settling = false;
    }
    if (freed.length === 0) return;
    const ids = new Set(freed.map((c) => c.id));
    const waiting = new Set(
      this.project
        .state()
        .violations.filter((v) => ids.has(v.holderClaimId))
        .map((v) => v.sessionId),
    );
    for (const id of waiting) {
      const h = this.hosts.peek(id);
      // The runner decides: it starts a turn only if every file it was refused is free now.
      if (h) queueMicrotask(() => void h.drive().catch(() => {}));
    }
  }

  /**
   * The periodic look (the server calls it; a test calls it with its own clock):
   *
   * - a claim left over from before this host opened, of a session that is not live, is released;
   * - any other claim expires (`claim.expired`) once its session said nothing, and was given
   *   no new claim, for `claimIdleMs`;
   * - a host at rest, with nobody attached and untouched for `sessionIdleMs`, is closed.
   *
   * Returns what it did, for tests and logs.
   */
  sweep(now: number = this.now()): { released: number; expired: number; closed: string[] } {
    const claimIdle = this.opts.claimIdleMs ?? CLAIM_IDLE_MS;
    const sessionIdle = this.opts.sessionIdleMs ?? SESSION_IDLE_MS;
    let released = 0;
    let expired = 0;
    const active = Object.values(this.project.state().claims).filter((c) => c.status === "active");
    // A leftover claim stands in nobody's way (a write that meets one frees it), so a ledger
    // that holds thousands of them is tidied a few hundred at a look.
    const left = active.filter((c) => this.leftover(c)).slice(0, LEFTOVERS_PER_SWEEP);
    for (const c of left) this.project.release(c.sessionId, c.id);
    released += left.length;
    if (left.length) this.afterRelease(left, undefined, LEFTOVERS_PER_SWEEP);
    const kept = active.filter((c) => !left.includes(c));
    for (const id of new Set(kept.map((c) => c.sessionId))) {
      if (claimIdle <= 0) break;
      const own = kept.filter((c) => c.sessionId === id);
      const last = Math.max(
        this.spoke.get(id) ?? this.openedAt,
        ...own.map((c) => this.claimedAt.get(c.id) ?? 0),
      );
      if (now - last < claimIdle) continue;
      const freed = this.project.releaseAll(id, true);
      expired += freed.length;
      this.afterRelease(freed);
    }
    // A contention left over from before this host opened, with no live session in it, is over.
    let over = 0;
    this.project.settleContentions(
      (c) =>
        over < LEFTOVERS_PER_SWEEP &&
        !this.contendedHere.has(c.id) &&
        c.sessionIds.every((id) => !this.isLive(id)) &&
        ++over > 0,
      SETTLED_NOTE,
    );
    const closed: string[] = [];
    for (const [id, h] of [...this.hosts]) {
      if (h.pinned || h.busy || !h.atRest()) continue;
      if (now - (this.hosts.touched.get(id) ?? this.openedAt) < sessionIdle) continue;
      this.evict(id, h);
      closed.push(id);
    }
    if (closed.length || released || expired) this.touchSummary();
    return { released, expired, closed };
  }

  /** Close a host that is at rest; the session stays where it was, in the store. */
  private evict(sessionId: string, h: SessionHost): void {
    h.close();
    this.evicted.add(h);
    this.hosts.delete(sessionId);
    this.closedTimes.set(sessionId, (this.closedTimes.get(sessionId) ?? 0) + 1);
  }

  /** How many times a session's host was closed as idle here: its stored log may differ after each. */
  closings(sessionId: string): number {
    return this.closedTimes.get(sessionId) ?? 0;
  }

  // ---- the summary ------------------------------------------------------------------------

  /**
   * The project's summary as it stands now (summaries.ts). A session this host does not hold
   * is at rest, which is what makes the count exact without reading any log.
   */
  summary(): ProjectSummary {
    if (this.summaryCache) return this.summaryCache;
    const made = summarise(
      factsOfState(this.project.state()),
      (id) => this.hosts.peek(id)?.session.state() ?? null,
      this.opts.isPrivate,
    );
    this.summaryCache = made;
    return made;
  }

  /** Something a summary counts changed: it is made again when next read, and told on shortly. */
  touchSummary(): void {
    this.summaryCache = null;
    if (!this.opts.onSummary || this.summaryTimer) return;
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = null;
      this.opts.onSummary?.(this.summary());
    }, 100);
    this.summaryTimer.unref();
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

  /** The ledger as one subscriber may read it (privacy.ts): whole, or the window it asked for. */
  private snapshot(sub: ProjectSubscriber): void {
    const sight = this.opts.sight;
    const all = this.project.events();
    const see = (events: ProjectEvent[]) =>
      sight ? redactEvents(events, this.project.state(), (id) => sight(sub.userId, id)) : events;
    if (sub.tail === undefined || all.length <= sub.tail) {
      sub.send({ type: "project.snapshot", projectId: this.projectId, events: see(all) });
      return;
    }
    // A window: the state up to where the tail begins, then the tail. The state before the
    // tail is folded here once per subscriber who asks; the events after it are the newest.
    const cut = all.length - sub.tail;
    const before = foldProject(all.slice(0, cut));
    sub.send({
      type: "project.snapshot",
      projectId: this.projectId,
      events: see(all.slice(cut)),
      state: leanState(sight ? redactState(before, (id) => sight(sub.userId, id)) : before),
      fromSeq: all[cut]?.seq ?? 0,
    });
  }

  /**
   * A page of the ledger's events, oldest first, as one person may read them: the `limit`
   * events before `before` (a seq; the newest when absent). `prev` is the seq to ask before
   * next, or null when the page starts at the ledger's first event.
   */
  eventsPage(
    userId: string | null,
    before: number | undefined,
    limit: number,
  ): { events: ProjectEvent[]; prev: number | null } {
    const all = this.project.events();
    const end = before === undefined ? all.length : Math.max(0, Math.min(all.length, before));
    const start = Math.max(0, end - limit);
    const sight = this.opts.sight;
    const page = all.slice(start, end);
    return {
      events: sight ? redactEvents(page, this.project.state(), (id) => sight(userId, id)) : page,
      prev: start > 0 ? start : null,
    };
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
    if (this.summaryTimer) clearTimeout(this.summaryTimer);
    this.summaryTimer = null;
    // The summary as the project is left: what the next start answers the first page from.
    this.summaryCache = null;
    this.opts.onSummary?.(this.summary());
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
        let v = project.checkWrite(sessionId, path);
        // A file held by a session that is no longer live is free: its claim is let go here,
        // the moment it would have stood in someone's way.
        for (let i = 0; !v.ok && host.leftover(v.holder) && i < 64; i++) {
          project.release(v.holder.sessionId, v.holder.id);
          host.afterRelease([v.holder]);
          v = project.checkWrite(sessionId, path);
        }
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
        // The turn is over: a session that came to rest holds nothing more.
        host.settle(sessionId);
      },
      holds(claimId) {
        return project.state().claims[claimId]?.status === "active";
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
    // One event, written out once: every subscriber who reads it whole is handed the same text.
    let text: string | null = null;
    for (const s of this.subscribers) {
      const event = sight ? redactEvent(e, this.project.state(), (id) => sight(s.userId, id)) : e;
      if (!event) continue;
      if (event === e && s.sendRaw) {
        text ??= JSON.stringify({ type: "project.event", event: e });
        s.sendRaw(text);
      } else s.send({ type: "project.event", event });
    }
    this.scheduleFlush();
    this.touchSummary();
    if (e.kind === "claim.granted") this.claimedAt.set(e.payload.claimId, this.now());
    if (e.kind === "fleet.contention.opened") this.contendedHere.add(e.payload.contentionId);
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
    this.spoke.set(sessionId, this.now());
    this.hosts.touched.set(sessionId, this.now());
    this.touchSummary();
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
      // Only the live sessions contend: one at rest has nothing left to collide with.
      const found: DetectedContention[] = detectFleetContentions(
        this.project.state(),
        this.sessionStates(),
        (id) => this.isLive(id),
      );
      for (const f of found)
        this.project.openContention(f.kind, f.sessionIds, f.resource, f.detail);
    } finally {
      this.detecting = false;
    }
  }

  private mirror(c: FleetContention): void {
    for (const id of c.sessionIds) {
      // A session that is not hosted is told when it is next opened (`session()`).
      const h = this.hosts.peek(id);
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

/**
 * A ledger state without the text of the briefs: what a list or a windowed snapshot carries.
 * The briefs of one session are fetched when it is opened (`GET .../sessions/:s/row`).
 */
export function leanState(st: ProjectState): ProjectState {
  const sessions: ProjectState["sessions"] = {};
  for (const [id, ss] of Object.entries(st.sessions)) sessions[id] = { ...ss, briefs: [] };
  return { ...st, sessions };
}

export type { Actor };
