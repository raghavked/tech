/**
 * SessionHost: the single authoritative actor for one session. All clients' commands pass
 * through here, every event is persisted and fanned out, and one runner per branch drives
 * the agent. This is the shape a Durable Object or a single-partition actor would have.
 */
import { phaseOf } from "@henosis/fleet";
import {
  handoffBrief,
  KernelError,
  rankOf,
  type SerializedLog,
  Session,
  workspacePath,
} from "@henosis/kernel";
import type {
  Actor,
  ClientMessage,
  PresenceEntry,
  Role,
  ServerMessage,
  SessionEvent,
  SessionPolicy,
} from "@henosis/protocol";
import { MAIN_BRANCH, type ROLE_RANK, reconnectBackoffMs } from "@henosis/protocol";
import {
  type DeskAccess,
  type Firewall,
  type MemoryAccess,
  type Model,
  Runner,
  type SkillAccess,
  type ToolRegistry,
  type WorkspaceGuard,
} from "@henosis/runner";
import type { SessionConnectors } from "./connectors.js";
import { blobStoreFor } from "./storage.js";
import { FileStore, type LiveStore, LogWriter } from "./store/index.js";

export interface ClientLink {
  actor: Actor;
  branch: string;
  status: string;
  send(msg: ServerMessage): void;
  /**
   * The same message, already written out. A host that tells many clients one thing writes it
   * once and hands every client the same text; a link without it is sent the message itself.
   */
  sendRaw?: ((text: string) => void) | undefined;
  /**
   * The client asked for presence as changes (`join` with `presence: "delta"`): it is sent the
   * whole list once, as it joins, and after that only who changed and who left.
   */
  deltas?: boolean | undefined;
}

export interface HostOptions {
  /** The store root; blobs live under it in every edition. */
  root: string;
  /** Where the log is read and flushed; a `FileStore` on `root` when absent. */
  store?: LiveStore | undefined;
  sessionId: string;
  model: Model;
  tools: ToolRegistry;
  agent?: Actor;
  create?: { title: string; policy: SessionPolicy; projectId?: string; ownerId?: string | null };
  log?: (line: string) => void;
  /** Fleet hook supplied by a ProjectHost. */
  guard?: WorkspaceGuard | undefined;
  /** Organisation memory hook supplied by a ProjectHost. */
  memory?: MemoryAccess | undefined;
  /** The workspace's firewall and guard setting, supplied by a ProjectHost. */
  firewall?: Firewall | undefined;
  /** Team skills hook supplied by a ProjectHost (docs/22_skills.md). */
  skills?: SkillAccess | undefined;
  /**
   * The workspace's connectors as this session may use them (docs/24_connectors.md): which
   * for who is present, and what of the log each reader may be sent.
   */
  connectors?: SessionConnectors | undefined;
  /** The desk's hook supplied by a ProjectHost (docs/25_desk_and_followups.md). */
  desk?: DeskAccess | undefined;
  /** Role to give a joining human, by actor id; falls back to first-in-owns. */
  roleFor?: ((actorId: string) => Role | null) | undefined;
  /** A person asked for the handoff brief: the project ledger records the read (`session.briefed`). */
  onBriefed?: ((actorId: string, atSeq: number, markdown: string) => void) | undefined;
}

const AGENT: Actor = { id: "agent", kind: "agent", name: "Agent" };

export class SessionHost {
  readonly session: Session;
  readonly sessionId: string;
  private readonly clients = new Set<ClientLink>();
  private readonly runners = new Map<string, Runner>();
  private readonly agent: Actor;
  private readonly writer: LogWriter;
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly connectors: SessionConnectors | null;
  /** The server's tools and, after them, this session's connector tools as they stand right now. */
  private readonly tools: ToolRegistry;
  /** Presence as it was last told, by person: what a change is measured against. */
  private told = new Map<string, string>();
  /** Above zero while one act (a join, a leave) is under way that ends in one presence message. */
  private holdPresence = 0;
  /** Set by `close()`: this host no longer speaks for the session unless it is taken up again. */
  private shut = false;
  /**
   * Set by whoever listens to this host's session for longer than one call (a council watching
   * its members): a pinned host is not closed as idle, so the listener keeps hearing it.
   */
  pinned = false;

  constructor(private readonly opts: HostOptions) {
    this.connectors = opts.connectors ?? null;
    const connectors = this.connectors;
    this.tools = connectors ? opts.tools.withDynamic(() => connectors.tools()) : opts.tools;
    this.sessionId = opts.sessionId;
    this.agent = opts.agent ?? AGENT;
    const logs = opts.store ?? new FileStore(opts.root);
    // File contents live with the store when it keeps them (a database), else in the folder.
    const store = blobStoreFor(logs, opts.root, opts.sessionId);
    const existing = logs.readLog("session", opts.sessionId) as SerializedLog | null;
    this.writer = new LogWriter(logs, "session", opts.sessionId, existing);
    if (existing) {
      this.session = Session.fromSerialized(existing, store);
    } else if (opts.create) {
      this.session = Session.create(opts.sessionId, opts.create.title, opts.create.policy, {
        store,
        projectId: opts.create.projectId ?? "default",
        ownerId: opts.create.ownerId ?? null,
      });
    } else {
      throw new KernelError("not_found", `no session ${opts.sessionId}`);
    }
    this.connectors?.attach(this.session);
    this.session.onEvent((e) => this.onEvent(e));
    this.flush();
    // Every participant who was present when the process died is now offline.
    for (const branch of this.session.branches()) {
      for (const p of Object.values(this.session.state(branch).participants)) {
        if (p.present && p.actor.kind === "human") this.session.leave(branch, p.actor.id);
      }
    }
    this.connectors?.sync();
    // Resume any branch whose turn was cut short.
    for (const branch of this.session.branches()) {
      if (this.session.state(branch).currentTurn) void this.runner(branch).drive();
    }
  }

  private onEvent(e: SessionEvent): void {
    // A reader is sent what is theirs to read: a personal connector's content goes only to the
    // people that connector is shared with (connectors.ts `viewEvents`).
    const viewOf = this.connectors?.viewer(e) ?? null;
    // One event, written out once: every client that reads it whole is handed the same text.
    let text: string | null = null;
    for (const c of this.clients) {
      if (c.branch !== e.branch) continue;
      if (viewOf) c.send({ type: "event", event: viewOf(c.actor.id) });
      else if (c.sendRaw) {
        text ??= JSON.stringify({ type: "event", event: e });
        c.sendRaw(text);
      } else c.send({ type: "event", event: e });
    }
    this.scheduleFlush();
    if (
      e.kind === "participant.joined" ||
      e.kind === "participant.left" ||
      e.kind === "role.changed" ||
      e.kind === "handoff.accepted"
    ) {
      this.broadcastPresence();
    }
  }

  /** How many sockets are attached right now. */
  get clientCount(): number {
    return this.clients.size;
  }

  /** Whether anything is under way here: a socket attached, or the agent in the middle of a drive. */
  get busy(): boolean {
    if (this.clients.size > 0) return true;
    for (const r of this.runners.values()) if (r.busy) return true;
    return false;
  }

  /**
   * Whether the session is at rest on every branch: nothing running, nothing waiting on a
   * person, and no turn the agent would start by itself. True at the end of a last turn, while
   * the drive that ran it is still returning. A session at rest holds no files.
   */
  resting(): boolean {
    for (const branch of this.session.branches())
      if (phaseOf(this.session.state(branch)) !== "rested") return false;
    for (const r of this.runners.values()) if (r.shouldTurn()) return false;
    return true;
  }

  /** At rest with nothing under way: the host may be closed until someone comes back to it. */
  atRest(): boolean {
    return !this.busy && this.resting();
  }

  /** Whether this host was closed (and not taken up again). */
  get closed(): boolean {
    return this.shut;
  }

  /** A closed host that is spoken through again (a reference kept across its closing) serves on. */
  revive(): void {
    this.shut = false;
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

  flush(): void {
    this.writer.flush(this.session.log.serialize());
  }

  close(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const r of this.runners.values()) r.stop();
    // A stopped runner never drives again: one that is asked for later is made anew.
    this.runners.clear();
    this.flush();
    // The store keeps no copy of a log whose host is gone (store/fileStore.ts).
    this.writer.letGo();
    this.shut = true;
  }

  /**
   * The agent takes its seat: it joins the circle once, as the session is made, under the name
   * the stream gives it, not later as a side effect of the first thing anyone does. A no-op
   * when it is already in.
   */
  seatAgent(): void {
    this.runner(MAIN_BRANCH);
  }

  /** Drive the agent on a branch until it has nothing to do (used by the project host and tests). */
  drive(branch: string = MAIN_BRANCH): Promise<void> {
    return this.runner(branch).drive();
  }

  private runner(branch: string): Runner {
    let r = this.runners.get(branch);
    if (!r) {
      const runnerOpts = {
        ...(this.opts.log ? { log: this.opts.log } : {}),
        guard: this.opts.guard,
        memory: this.opts.memory,
        firewall: this.opts.firewall,
        skills: this.opts.skills,
        connectors: this.connectors?.access(),
        desk: this.opts.desk,
      };
      r = new Runner(this.session, branch, this.agent, this.opts.model, this.tools, runnerOpts);
      this.runners.set(branch, r);
    }
    return r;
  }

  presence(): PresenceEntry[] {
    const seen = new Map<string, PresenceEntry>();
    for (const c of this.clients) {
      const p = this.session.state(c.branch).participants[c.actor.id];
      seen.set(c.actor.id, {
        actor: c.actor,
        role: p?.role ?? "observer",
        branch: c.branch,
        status: c.status,
        online: true,
      });
    }
    for (const branch of this.session.branches()) {
      for (const p of Object.values(this.session.state(branch).participants)) {
        if (p.actor.kind !== "human" || seen.has(p.actor.id)) continue;
        seen.set(p.actor.id, { actor: p.actor, role: p.role, branch, status: "", online: false });
      }
    }
    return [...seen.values()].sort((a, b) => a.actor.id.localeCompare(b.actor.id));
  }

  /**
   * Tell everyone who is here. A client that asked for changes is sent only who changed and
   * who left since the last telling (and nothing when nothing did); every other client is sent
   * the whole list, as before. `whole` is a client that has just joined: it is sent the whole
   * list whatever it asked for. Each message is written out once for all who get it.
   */
  private broadcastPresence(whole?: ClientLink): void {
    if (this.holdPresence > 0) return;
    const entries = this.presence();
    const now = new Map(entries.map((e) => [e.actor.id, JSON.stringify(e)]));
    const upsert = entries.filter((e) => this.told.get(e.actor.id) !== now.get(e.actor.id));
    const remove = [...this.told.keys()].filter((id) => !now.has(id));
    this.told = now;
    const full: ServerMessage = { type: "presence", entries };
    const delta: ServerMessage = { type: "presence.delta", upsert, remove };
    let fullText: string | null = null;
    let deltaText: string | null = null;
    for (const c of this.clients) {
      if (c.deltas && c !== whole) {
        if (upsert.length === 0 && remove.length === 0) continue;
        if (c.sendRaw) {
          deltaText ??= JSON.stringify(delta);
          c.sendRaw(deltaText);
        } else c.send(delta);
      } else if (c.sendRaw) {
        fullText ??= JSON.stringify(full);
        c.sendRaw(fullText);
      } else c.send(full);
    }
  }

  /** Do one act that changes who is here, and tell it once at the end. */
  private oncePresence(fn: () => void, whole?: ClientLink): void {
    this.holdPresence += 1;
    try {
      fn();
    } finally {
      this.holdPresence -= 1;
    }
    this.broadcastPresence(whole);
  }

  /** Attach a client. The first human to join a fresh session becomes its owner. */
  join(link: ClientLink): void {
    this.joinWithRole(link, null);
  }

  /**
   * Attach a client with a role derived from identity; null falls back to first-in-owns.
   * `sinceSeq` (reconnect-resume) trims the snapshot to the events after that seq; `attempt`
   * is the dial count the client reported, echoed in the snapshot's `reconnect` with the delay
   * the server asks it to wait before its next dial should this socket drop.
   */
  joinWithRole(link: ClientLink, derived: Role | null, sinceSeq?: number, attempt = 0): void {
    const branch = this.session.log.hasBranch(link.branch) ? link.branch : MAIN_BRANCH;
    link.branch = branch;
    const st = this.session.state(branch);
    const hasOwner = Object.values(st.participants).some((p) => p.role === "owner");
    const existing = st.participants[link.actor.id];
    const fromOpts = this.opts.roleFor?.(link.actor.id) ?? null;
    const role =
      derived ?? fromOpts ?? (existing ? existing.role : hasOwner ? "contributor" : "owner");
    // One arrival, one join line: a second socket of someone already here (a tab, a vote cast
    // from a toast) attaches without the session saying they joined again.
    const here =
      existing?.present === true &&
      existing.role === role &&
      existing.actor.name === link.actor.name;
    // One arrival is told once: the join line to those already here, then who is here to all.
    this.oncePresence(() => {
      if (!here) this.session.join(branch, link.actor, role);
      // Who is here decides which personal connectors the agent may use: said once, before the
      // newcomer is sent anything.
      this.connectors?.sync(here ? undefined : { joined: link.actor.name });
      this.clients.add(link);
      link.send({ type: "joined", sessionId: this.sessionId, branch });
      const events = this.eventsSince(branch, sinceSeq, link.actor.id);
      const resumed = sinceSeq !== undefined && (events.length === 0 || events[0]?.seq !== 0);
      link.send({
        type: "snapshot",
        branch,
        events,
        reconnect: { attempt, delayMs: reconnectBackoffMs(attempt + 1), resumed },
      });
    }, link);
  }

  /**
   * The events of a branch after `sinceSeq`, or the whole branch when `sinceSeq` is absent or
   * not a seq the branch holds (the client is ahead of a restored log, or on another branch).
   * Events on a branch have contiguous seqs from 0, so the slice is by index.
   */
  eventsSince(branch: string, sinceSeq?: number, viewerId?: string | null): SessionEvent[] {
    const all =
      viewerId === undefined ? this.session.events(branch) : this.eventsFor(branch, viewerId);
    if (sinceSeq === undefined) return all;
    const at = all[sinceSeq];
    if (!at || at.seq !== sinceSeq) return all;
    return all.slice(sinceSeq + 1);
  }

  /** A branch's events as one person may be sent them (every read of the log for a person goes through here). */
  eventsFor(branch: string, viewerId: string | null): SessionEvent[] {
    const all = this.session.events(branch);
    return this.connectors ? this.connectors.views(all, viewerId) : all;
  }

  /** The folded state of a branch as one person may read it. */
  stateFor(branch: string, viewerId: string | null) {
    return this.connectors
      ? this.connectors.stateFor(branch, viewerId)
      : this.session.state(branch);
  }

  /** One event as nobody in particular may be told it: for what the server relays outside the session. */
  publicEvent(e: SessionEvent): SessionEvent {
    return this.connectors ? this.connectors.view(e, null) : e;
  }

  /** The connectors this session uses and the ones set aside, for its Details. */
  connectorsView() {
    return this.connectors?.describe() ?? { inUse: [], aside: [] };
  }

  leave(link: ClientLink): void {
    if (!this.clients.delete(link)) return;
    this.oncePresence(() => {
      const stillHere = [...this.clients].some(
        (c) => c.actor.id === link.actor.id && c.branch === link.branch,
      );
      if (!stillHere && this.session.state(link.branch).participants[link.actor.id]?.present) {
        this.session.leave(link.branch, link.actor.id);
        this.connectors?.sync({ left: link.actor.name });
      }
    });
  }

  handle(link: ClientLink, msg: ClientMessage): void {
    const s = this.session;
    const b = link.branch;
    const me = link.actor.id;
    try {
      switch (msg.type) {
        case "join":
          throw new KernelError("invalid", "already joined");
        case "directive": {
          // `ref` is a host's mark (a council's step); a client's directive carries none.
          const { ref: _ref, ...input } = msg.input;
          s.directive(b, me, input);
          break;
        }
        case "withdraw":
          s.withdraw(b, me, msg.directiveId);
          break;
        case "resolve":
          s.resolve(b, me, msg.contentionId, msg.winner, msg.replacement);
          break;
        case "vote":
          s.vote(b, me, msg.approvalId, msg.vote, msg.rating, msg.note, msg.override ?? false);
          break;
        // Plan first: a rating or a decision may approve the plan; the drive below resumes the
        // runner, the way a granted approval does.
        case "plan.rate":
          s.ratePlan(b, me, msg.planId, msg.rating, msg.note);
          break;
        case "plan.decide":
          s.decidePlan(b, me, msg.planId, msg.status, msg.note);
          break;
        case "handoff.request":
          s.requestHandoff(b, me, msg.to);
          break;
        case "handoff.accept":
          s.acceptHandoff(b, me, msg.handoffId);
          break;
        case "handoff.decline":
          s.declineHandoff(b, me, msg.handoffId);
          break;
        case "role":
          s.setRole(b, me, msg.actorId, msg.role);
          break;
        case "checkpoint":
          s.checkpoint(b, me, msg.label);
          break;
        case "fork":
          s.fork(b, me, msg.branch, msg.fromCheckpoint);
          break;
        case "merge":
          s.merge(b, me, msg.source);
          break;
        case "switch": {
          if (!s.log.hasBranch(msg.branch))
            throw new KernelError("unknown_branch", `unknown branch ${msg.branch}`);
          const was = link.branch;
          this.clients.delete(link);
          this.leave({ ...link, branch: was });
          link.branch = msg.branch;
          const st = s.state(msg.branch);
          const role =
            st.participants[me]?.role ?? s.state(was).participants[me]?.role ?? "contributor";
          s.join(msg.branch, link.actor, role);
          this.connectors?.sync();
          this.clients.add(link);
          link.send({ type: "joined", sessionId: this.sessionId, branch: msg.branch });
          link.send({
            type: "snapshot",
            branch: msg.branch,
            events: this.eventsFor(msg.branch, me),
          });
          this.broadcastPresence();
          break;
        }
        case "note":
          s.note(b, me, msg.text);
          break;
        case "write":
          // A person's edit from the Work panel: logged in their name, nothing for the agent to do.
          this.humanWrite(b, me, msg.path, msg.content, msg.base);
          return;
        case "presence":
          link.status = msg.status;
          this.broadcastPresence();
          return;
        case "brief": {
          // The brief is written from what this person may read of the log.
          const st = this.stateFor(b, me);
          const markdown = handoffBrief(st, { forActor: me, events: this.eventsFor(b, me) });
          link.send({ type: "brief", markdown });
          this.opts.onBriefed?.(me, st.seq, markdown);
          return;
        }
        case "leave":
          this.leave(link);
          return;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      link.send({ type: "error", message });
      return;
    }
    void this.runner(b).drive();
  }

  /**
   * A person writes a file. The kernel decides who may (a contributor or above, on the version
   * they opened); the project's claims decide where, exactly as for the agent's write: a path
   * another session holds is refused and the refusal is logged (`workspace.blocked`).
   */
  private humanWrite(
    branch: string,
    actorId: string,
    rawPath: string,
    content: string,
    base: string | null | undefined,
  ): void {
    const s = this.session;
    const st = s.state(branch);
    // Authority first, so an observer learns nothing of who holds what.
    if (st.participants[actorId]?.actor.kind !== "human" || rankOf(st, actorId) < 1)
      throw new KernelError("unauthorized", `${actorId} is an observer and cannot write files`);
    const path = workspacePath(rawPath);
    if (!path) throw new KernelError("invalid", "that is not a path in the workspace");
    const current = st.workspace[path] ?? null;
    if (base !== undefined && base !== current)
      throw new KernelError(
        "conflict",
        `${path} changed since you opened it; read the new version and edit again`,
      );
    const verdict = this.opts.guard?.checkWrite(path);
    if (verdict && !verdict.ok) {
      s.recordBlockedWrite(branch, actorId, path, verdict.holderSessionId, verdict.claimId);
      throw new KernelError(
        "conflict",
        `${path} is held by ${verdict.holderOwner}'s session; ask them to release it or work elsewhere`,
      );
    }
    s.edit(branch, actorId, path, content, base);
  }

  /** Grant a role directly (used by the CLI demo and tests). */
  grant(branch: string, by: string, actorId: string, role: keyof typeof ROLE_RANK): void {
    this.session.setRole(branch, by, actorId, role);
  }
}
