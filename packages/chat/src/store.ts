/**
 * Chat: the command layer over one organisation's chat log. Authority lives here:
 *
 * - any member of the organisation creates a group and is its first member; its scope is the
 *   organisation, or a team or a project of the organisation, never somewhere else;
 * - a member of the group posts to it;
 * - any member of the group convenes a council in it and instructs its models in private; the
 *   convener or a lead ends one early; the host records what the models say. A council has a
 *   bounded number of members and rounds;
 * - a lead or admin of the group's scope, the person who created the group, or a host the
 *   creator named, adds and removes members and renames the group, while they are in it;
 * - a person adds themself only to a group of the whole organisation; a group of a team or a
 *   project needs an invite. A person may always leave, and a creator who leaves hands the
 *   group to the member who has been in it longest when no host stays;
 * - an agent is added by a member of the group who owns that session, or by a lead;
 * - a group's name is free in the organisation or the group is not created; `nameFree`
 *   answers before the fact so a sheet can say so while the name is typed.
 *
 * Who is a lead, who owns a session and who is in the organisation come from a `ChatDirectory`
 * the host supplies, so the log itself stays pure.
 */
import { ChainLog, KernelError, type SerializedChain, shortId } from "@henosis/kernel";
import { MAIN_BRANCH, type Usage, ZERO_USAGE } from "@henosis/protocol";
import type { Council } from "./council.js";
import { type CouncilRoundRef, councilNext } from "./councilProtocol.js";
import {
  type ChatEvent,
  type ChatEventBody,
  type ChatMember,
  ChatMember as ChatMemberSchema,
  type ChatScope,
  ChatScope as ChatScopeSchema,
  type CouncilCite,
  type CouncilDissent,
  type CouncilMember,
  CouncilMember as CouncilMemberSchema,
  type CouncilOutcome,
  type CouncilReportStatus,
  type CouncilRound,
  type CouncilStance,
  type CouncilStep,
  DEFAULT_COUNCIL_ROUNDS,
  type GroupRole,
  MAX_COUNCIL_MEMBERS,
  MAX_COUNCIL_ROUND_PLAN,
  MAX_DISCUSSION_ROUNDS,
  type Mention,
  memberName,
  sameCouncilMember,
  sameMember,
} from "./events.js";
import { mentionsIn } from "./mentions.js";
import {
  type ChatState,
  foldChat,
  type Group,
  hasAgent,
  isHost,
  isMember,
  type Message,
  nameTaken,
  reduceChat,
  successorOf,
} from "./state.js";

export type SerializedChat = SerializedChain<ChatEvent>;

/** The chat log: one branch, hash-chained, never forked. */
export class ChatLog extends ChainLog<ChatEventBody, ChatEvent> {
  constructor() {
    super(null);
  }
  static fromSerialized(data: SerializedChat): ChatLog {
    return new ChatLog().load(data);
  }
}

/** What the host knows about people and sessions; the chat asks, never assumes. */
export interface ChatDirectory {
  /** A person in the organisation, or null when unknown here. */
  person(userId: string): { id: string; name: string } | null;
  /** A session in one of the organisation's projects, or null when unknown. */
  agent(
    projectId: string,
    sessionId: string,
  ): { projectId: string; sessionId: string; title: string; ownerId: string | null } | null;
  /** Is this person a lead or admin for the scope (team, project, or the organisation)? */
  isLead(userId: string, scope: ChatScope): boolean;
  /**
   * A member model's profile (users.json `agent`, or the org's agents.json), or null when
   * unknown. A directory without profiles takes council members on trust.
   */
  profile?(profileId: string): { id: string; name: string; ownerId: string | null } | null;
  /**
   * Whether a scope names a team and a project of this organisation. A directory without it
   * takes any scope as given; one with it refuses a group scoped to somewhere it does not know.
   */
  scope?(scope: ChatScope): boolean;
  /**
   * Whether a person is inside a scope (on the team, on the project, or simply in the
   * organisation for an empty scope): the people who may find a group of that scope. A
   * directory without it lets nobody find a group they are not in.
   */
  inScope?(userId: string, scope: ChatScope): boolean;
}

/** A directory with no identity file: everyone is in, nobody leads, sessions are taken on trust. */
export const OPEN_DIRECTORY: ChatDirectory = {
  person: (id) => ({ id, name: id }),
  agent: (projectId, sessionId) => ({ projectId, sessionId, title: sessionId, ownerId: null }),
  isLead: () => false,
};

export interface ConveneInput {
  task: string;
  members: CouncilMember[];
  /** Defaults to the member model the convener owns, else the first member. */
  chair?: CouncilMember;
  rounds?: CouncilRound[];
  discussionRounds?: number;
  budget?: number | null;
}

/** The host records what a model said; everything but the text is optional. */
export interface SaidInput {
  text: string;
  usage?: Usage;
  cites?: CouncilCite[];
  stance?: CouncilStance;
  /** The model id that answered, and whose API it was called through. */
  model?: string | undefined;
  provider?: string | undefined;
}

/** The actor a council's host-side events are recorded under. */
export const COUNCIL_HOST_ACTOR = "council";
/** Who a message of the desk is from: no project and no session, the workspace's own agent. */
export const DESK_AUTHOR = { projectId: "~desk", sessionId: "desk" } as const;
/** Whether a message's author is the desk. */
export function isDeskAuthor(a: { kind: string; projectId?: string; sessionId?: string }): boolean {
  return (
    a.kind === "agent" &&
    a.projectId === DESK_AUTHOR.projectId &&
    a.sessionId === DESK_AUTHOR.sessionId
  );
}
/** A message that calls the desk: `@desk` or `@the desk`, at a word boundary. */
export const DESK_MENTION = /(^|[^\p{L}\p{N}_@])@(?:the[ -])?desk(?![\p{L}\p{N}_])/iu;

export interface CreateGroupInput {
  name: string;
  scope?: ChatScope;
  purpose?: string;
  members?: ChatMember[];
}

export type ChatListener = (event: ChatEvent, state: ChatState) => void;

export interface ChatOptions {
  directory?: ChatDirectory;
  /** Wall clock for message timestamps; injectable for deterministic tests. */
  now?: () => number;
}

export class Chat {
  readonly log: ChatLog;
  private current: ChatState;
  private readonly listeners = new Set<ChatListener>();
  private readonly directory: ChatDirectory;
  private readonly now: () => number;
  /** How many member models one council may convene here; whoever hosts the chat may set it. */
  councilMembersMax = MAX_COUNCIL_MEMBERS;

  constructor(log: ChatLog = new ChatLog(), opts: ChatOptions = {}) {
    this.log = log;
    this.directory = opts.directory ?? OPEN_DIRECTORY;
    this.now = opts.now ?? (() => Date.now());
    this.current = foldChat(log.eventsOf(MAIN_BRANCH));
  }

  static create(orgId: string, opts: ChatOptions = {}): Chat {
    const c = new Chat(new ChatLog(), opts);
    c.emit("system", { kind: "chat.created", payload: { orgId } });
    return c;
  }

  static fromSerialized(data: SerializedChat, opts: ChatOptions = {}): Chat {
    return new Chat(ChatLog.fromSerialized(data), opts);
  }

  state(): ChatState {
    return this.current;
  }

  events(): ChatEvent[] {
    return this.log.eventsOf(MAIN_BRANCH);
  }

  onEvent(fn: ChatListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ---- groups ------------------------------------------------------------------------

  /** Is this name free for a new group? The sheet asks as the name is typed. */
  nameFree(name: string): boolean {
    return name.trim().length > 0 && !nameTaken(this.current, name);
  }

  createGroup(by: string, input: CreateGroupInput): Group {
    const who = this.directory.person(by);
    if (!who) throw new KernelError("unauthorized", `${by} is not in this organisation`);
    const name = input.name.trim();
    if (!name) throw new KernelError("invalid", "a group needs a name");
    if (nameTaken(this.current, name))
      throw new KernelError("conflict", `#${name} is taken; pick another name`);
    const scope = ChatScopeSchema.parse(input.scope ?? {});
    // A group belongs to a team or a project of its own organisation, or to the organisation.
    if (this.directory.scope && !this.directory.scope(scope))
      throw new KernelError("not_found", "That team or project is not in this organisation.");
    const groupId = shortId("grp", this.current.orgId, name, by, this.current.seq + 1);
    this.emit(by, {
      kind: "group.created",
      payload: { groupId, name, scope, purpose: (input.purpose ?? "").trim() },
    });
    this.addMember(by, groupId, { kind: "human", userId: by, name: who.name });
    for (const m of input.members ?? []) {
      if (m.kind === "human" && m.userId === by) continue;
      this.addMember(by, groupId, m);
    }
    return this.group(groupId);
  }

  rename(by: string, groupId: string, name: string, purpose?: string): ChatEvent {
    const g = this.group(groupId);
    this.requireManager(by, g);
    const n = name.trim();
    if (!n) throw new KernelError("invalid", "a group needs a name");
    return this.emit(by, {
      kind: "group.renamed",
      payload: {
        groupId,
        name: n,
        ...(purpose === undefined ? {} : { purpose: purpose.trim() }),
      },
    });
  }

  /**
   * Can this person add this member? Leads, the creator and the hosts add anyone. A member of
   * the group adds an agent whose session they own. A person adds themself only to a group of
   * the whole organisation ("anyone can find and join it"); a group of a team or a project
   * needs an invite from someone who manages it.
   */
  canAdd(by: string, g: Group, member: ChatMember): boolean {
    if (this.directory.isLead(by, g.scope) || isHost(g, by)) return true;
    if (member.kind === "human")
      return member.userId === by && !g.scope.teamId && !g.scope.projectId;
    const a = this.directory.agent(member.projectId, member.sessionId);
    return a?.ownerId === by && isMember(g, by);
  }

  /** Can this person remove this member? Leads, the creator and the hosts; a session's owner takes their own agent out; anyone leaves. */
  canRemove(by: string, g: Group, member: ChatMember): boolean {
    if (this.directory.isLead(by, g.scope) || isHost(g, by)) return true;
    if (member.kind === "human") return member.userId === by;
    const a = this.directory.agent(member.projectId, member.sessionId);
    return a?.ownerId === by;
  }

  /** Can this person add or remove this member? Both, as the drawer asks before it shows its controls. */
  canManage(by: string, g: Group, member: ChatMember): boolean {
    return this.canAdd(by, g, member) && this.canRemove(by, g, member);
  }

  addMember(by: string, groupId: string, raw: ChatMember): ChatEvent | null {
    const g = this.group(groupId);
    const parsed = ChatMemberSchema.parse(raw);
    let member: ChatMember;
    if (parsed.kind === "human") {
      const who = this.directory.person(parsed.userId);
      if (!who) throw new KernelError("not_found", `${parsed.userId} is not in this organisation`);
      member = { kind: "human", userId: who.id, name: parsed.name ?? who.name };
    } else {
      const a = this.directory.agent(parsed.projectId, parsed.sessionId);
      if (!a)
        throw new KernelError(
          "not_found",
          `no session ${parsed.sessionId} in project ${parsed.projectId}`,
        );
      member = {
        kind: "agent",
        projectId: a.projectId,
        sessionId: a.sessionId,
        title: parsed.title ?? a.title,
      };
    }
    // The creator joins their own group; after that, authority applies.
    const creating = g.members.length === 0 && member.kind === "human" && member.userId === by;
    if (!creating && !this.canAdd(by, g, member))
      throw new KernelError(
        "unauthorized",
        member.kind === "agent"
          ? "only the session's owner, the group's creator, a host or a lead adds an agent"
          : "only the group's creator, a host or a lead adds a person",
      );
    if (g.members.some((m) => sameMember(m, member))) return null;
    return this.emit(by, { kind: "group.member.added", payload: { groupId, member } });
  }

  removeMember(by: string, groupId: string, raw: ChatMember): ChatEvent {
    const g = this.group(groupId);
    const member = ChatMemberSchema.parse(raw);
    const existing = g.members.find((m) => sameMember(m, member));
    if (!existing) throw new KernelError("not_found", `${memberName(member)} is not a member`);
    if (!this.canRemove(by, g, member))
      throw new KernelError(
        "unauthorized",
        "only the group's creator, a host or a lead removes members",
      );
    const heir = existing.kind === "human" ? successorOf(g, existing.userId) : null;
    const event = this.emit(by, {
      kind: "group.member.removed",
      payload: { groupId, member: existing },
    });
    // The creator hands the group on by leaving it: when they go and no host stays, the
    // person who has been in it longest becomes its host, on the record.
    if (heir)
      this.emit(by, { kind: "group.role.set", payload: { groupId, userId: heir, role: "host" } });
    return event;
  }

  /**
   * Hand the keys on: the creator or a lead makes a member a host, or a host a member again.
   * The creator's own role is fixed (they hand the group on by leaving it, not here).
   */
  setRole(by: string, groupId: string, userId: string, role: GroupRole): ChatEvent | null {
    const g = this.group(groupId);
    // While the creator is in the group the keys are theirs to hand on; once they have left,
    // a host does it.
    const holdsKeys = isMember(g, g.createdBy) ? g.createdBy === by : isHost(g, by);
    if (!(this.directory.isLead(by, g.scope) || holdsKeys))
      throw new KernelError("unauthorized", "only the group's creator or a lead names a host");
    if (!isMember(g, userId))
      throw new KernelError("not_found", `${userId} is not a member of ${g.name}`);
    if (userId === g.createdBy) throw new KernelError("invalid", "the creator's role is fixed");
    const now: GroupRole = g.hosts.includes(userId) ? "host" : "member";
    if (now === role) return null;
    return this.emit(by, { kind: "group.role.set", payload: { groupId, userId, role } });
  }

  // ---- messages ----------------------------------------------------------------------

  /** A person posts; the mentions are resolved against the group's members here and recorded. */
  post(
    by: string,
    groupId: string,
    text: string,
    replyTo?: string,
  ): { message: Message; mentions: Mention[]; event: ChatEvent } {
    const g = this.group(groupId);
    if (!isMember(g, by))
      throw new KernelError("unauthorized", `${by} is not a member of ${g.name}`);
    const t = text.trim();
    if (!t) throw new KernelError("invalid", "nothing to say");
    if (replyTo && !(this.current.messages[groupId] ?? []).some((m) => m.id === replyTo))
      throw new KernelError("not_found", `no message ${replyTo} in ${g.name}`);
    const mentions = mentionsIn(t, g);
    const messageId = shortId("msg", groupId, by, this.current.seq + 1, t);
    const event = this.emit(by, {
      kind: "message.posted",
      payload: {
        groupId,
        messageId,
        text: t,
        mentions,
        ...(replyTo ? { replyTo } : {}),
        at: this.now(),
      },
    });
    const message = (this.current.messages[groupId] ?? []).find((m) => m.id === messageId);
    if (!message) throw new KernelError("invalid", "message did not fold");
    return { message, mentions, event };
  }

  /** An agent member answers a message it was mentioned in; the first 1200 characters are kept. */
  agentReply(
    projectId: string,
    sessionId: string,
    groupId: string,
    inReplyTo: string,
    text: string,
    turn: number,
  ): ChatEvent {
    const g = this.group(groupId);
    if (!hasAgent(g, projectId, sessionId))
      throw new KernelError("unauthorized", `session ${sessionId} is not a member of ${g.name}`);
    const t = text.trim().slice(0, 1200);
    if (!t) throw new KernelError("invalid", "nothing to say");
    const messageId = shortId("msg", groupId, sessionId, this.current.seq + 1, t);
    return this.emit(`session:${sessionId}`, {
      kind: "message.agent.replied",
      payload: {
        groupId,
        messageId,
        inReplyTo,
        projectId,
        sessionId,
        text: t,
        turn,
        at: this.now(),
      },
    });
  }

  /**
   * The desk answers in a group (docs/25_desk_and_followups.md). The desk is the workspace's
   * own agent, a member of no group and reachable from every one, so its words are recorded as
   * an agent's reply under the reserved author `DESK_AUTHOR`.
   */
  deskReply(groupId: string, inReplyTo: string, text: string): ChatEvent {
    this.group(groupId);
    const t = text.trim().slice(0, 1200);
    if (!t) throw new KernelError("invalid", "nothing to say");
    const messageId = shortId("msg", groupId, DESK_AUTHOR.sessionId, this.current.seq + 1, t);
    return this.emit(DESK_AUTHOR.sessionId, {
      kind: "message.agent.replied",
      payload: {
        groupId,
        messageId,
        inReplyTo,
        projectId: DESK_AUTHOR.projectId,
        sessionId: DESK_AUTHOR.sessionId,
        text: t,
        turn: 0,
        at: this.now(),
      },
    });
  }

  /** Mark a group read up to `seq` (default: everything so far). Returns null when nothing advanced. */
  read(by: string, groupId: string, seq?: number): ChatEvent | null {
    const g = this.group(groupId);
    if (!isMember(g, by))
      throw new KernelError("unauthorized", `${by} is not a member of ${g.name}`);
    const upTo = seq ?? g.lastSeq;
    if ((this.current.reads[by]?.[groupId] ?? -1) >= upTo) return null;
    return this.emit(by, { kind: "group.read", payload: { groupId, seq: upTo } });
  }

  // ---- the council -------------------------------------------------------------------

  /** A member of the group convenes a council on a task with the member models they chose. */
  convene(by: string, groupId: string, input: ConveneInput): Council {
    const g = this.group(groupId);
    if (!isMember(g, by))
      throw new KernelError("unauthorized", `${by} is not a member of ${g.name}`);
    const task = input.task.trim();
    if (!task) throw new KernelError("invalid", "a council needs a task");
    const members: CouncilMember[] = [];
    for (const raw of input.members) {
      const m = this.resolveModel(raw);
      if (!members.some((x) => sameCouncilMember(x, m))) members.push(m);
    }
    if (members.length === 0) throw new KernelError("invalid", "a council needs a member model");
    if (members.length > this.councilMembersMax)
      throw new KernelError(
        "invalid",
        `A council holds at most ${this.councilMembersMax} member models and this one names ${members.length}. Take some out and convene again.`,
      );
    const chair = input.chair
      ? this.resolveModel(input.chair)
      : (members.find((m) => m.userId === by) ?? (members[0] as CouncilMember));
    const rounds = input.rounds?.length ? input.rounds : DEFAULT_COUNCIL_ROUNDS;
    if (rounds.length > MAX_COUNCIL_ROUND_PLAN)
      throw new KernelError(
        "invalid",
        `A council's plan has at most ${MAX_COUNCIL_ROUND_PLAN} rounds.`,
      );
    const discussionRounds = input.discussionRounds ?? 1;
    if (!Number.isInteger(discussionRounds) || discussionRounds < 0)
      throw new KernelError("invalid", "discussionRounds must be a whole number");
    if (discussionRounds > MAX_DISCUSSION_ROUNDS)
      throw new KernelError(
        "invalid",
        `A council discusses for at most ${MAX_DISCUSSION_ROUNDS} rounds.`,
      );
    const budget = input.budget ?? null;
    if (budget !== null && (!Number.isInteger(budget) || budget < 1))
      throw new KernelError("invalid", "a budget is a positive number of tokens");
    const councilId = shortId("cnc", groupId, by, this.current.seq + 1, task);
    this.emit(by, {
      kind: "council.convened",
      payload: {
        councilId,
        groupId,
        task,
        chair,
        members,
        rounds,
        discussionRounds,
        budget,
        by,
      },
    });
    return this.council(councilId);
  }

  /** A person's private word to one model: lands as a steer in its session, cited next round. */
  instruct(by: string, councilId: string, member: CouncilMember | string, text: string): ChatEvent {
    const c = this.openCouncil(councilId);
    const g = this.group(c.groupId);
    if (!isMember(g, by))
      throw new KernelError("unauthorized", `${by} is not a member of ${g.name}`);
    const target = this.councilMember(c, member);
    const t = text.trim();
    if (!t) throw new KernelError("invalid", "nothing to say");
    return this.emit(by, {
      kind: "council.instructed",
      payload: { councilId, member: target, by, text: t },
    });
  }

  /** The convener or a lead ends a council early; the host ends it when it is done. */
  endCouncil(by: string, councilId: string, summary = ""): ChatEvent {
    const c = this.openCouncil(councilId);
    const g = this.group(c.groupId);
    if (c.by !== by && !this.directory.isLead(by, g.scope))
      throw new KernelError("unauthorized", "only the convener or a lead ends a council");
    const who = this.directory.person(by)?.name ?? by;
    return this.conclude(councilId, "abandoned", summary.trim() || `Ended by ${who}.`);
  }

  // The host's side: it runs the rounds and records them. Trusted, like an agent's reply.

  startRound(councilId: string, ref: CouncilRoundRef): ChatEvent | null {
    const c = this.openCouncil(councilId);
    if (c.rounds.some((r) => r.round === ref.round && r.index === ref.index)) return null;
    return this.emit(COUNCIL_HOST_ACTOR, {
      kind: "council.round.started",
      payload: { councilId, round: ref.round, index: ref.index },
    });
  }

  said(
    councilId: string,
    ref: CouncilRoundRef,
    member: CouncilMember | string,
    input: SaidInput,
  ): ChatEvent {
    const c = this.openCouncil(councilId);
    const who = this.councilMember(c, member);
    const text = input.text.trim().slice(0, 12_000);
    if (!text) throw new KernelError("invalid", "nothing to say");
    return this.emit(`model:${who.profileId}`, {
      kind: "council.said",
      payload: {
        councilId,
        round: ref.round,
        index: ref.index,
        member: who,
        text,
        usage: input.usage ?? ZERO_USAGE,
        cites: input.cites ?? [],
        ...(input.stance ? { stance: input.stance } : {}),
        ...(input.model ? { model: input.model.slice(0, 160) } : {}),
        ...(input.provider ? { provider: input.provider.slice(0, 40) } : {}),
      },
    });
  }

  synthesise(
    councilId: string,
    planId: string,
    steps: CouncilStep[],
    dissent: CouncilDissent[] = [],
  ): ChatEvent {
    const c = this.openCouncil(councilId);
    if (steps.length === 0) throw new KernelError("invalid", "a synthesis needs steps");
    const ids = new Set<string>();
    const resolved = steps.map((s) => {
      if (ids.has(s.id)) throw new KernelError("invalid", `step ${s.id} appears twice`);
      ids.add(s.id);
      return { ...s, owner: this.councilMember(c, s.owner) };
    });
    return this.emit(`model:${c.chair.profileId}`, {
      kind: "council.synthesised",
      payload: {
        councilId,
        planId,
        steps: resolved,
        dissent: dissent.map((d) => ({ member: this.councilMember(c, d.member), text: d.text })),
      },
    });
  }

  assign(councilId: string, stepId: string, projectId: string, sessionId: string): ChatEvent {
    const c = this.openCouncil(councilId);
    const step = this.councilStep(c, stepId);
    return this.emit(COUNCIL_HOST_ACTOR, {
      kind: "council.assigned",
      payload: { councilId, stepId, owner: step.owner, projectId, sessionId },
    });
  }

  report(
    councilId: string,
    stepId: string,
    status: CouncilReportStatus,
    text = "",
    usage?: Usage,
  ): ChatEvent {
    const c = this.openCouncil(councilId);
    const step = this.councilStep(c, stepId);
    if (!c.assignments[stepId])
      throw new KernelError("invalid", `step ${stepId} has not been assigned`);
    return this.emit(`model:${step.owner.profileId}`, {
      kind: "council.reported",
      payload: {
        councilId,
        stepId,
        owner: step.owner,
        status,
        text: text.trim().slice(0, 12_000),
        usage: usage ?? ZERO_USAGE,
      },
    });
  }

  /** Close the council with its total spend on the record. */
  conclude(councilId: string, outcome: CouncilOutcome, summary = ""): ChatEvent {
    const c = this.openCouncil(councilId);
    return this.emit(COUNCIL_HOST_ACTOR, {
      kind: "council.concluded",
      payload: { councilId, outcome, summary: summary.trim().slice(0, 12_000), usage: c.usage },
    });
  }

  council(councilId: string): Council {
    const c = this.current.councils[councilId];
    if (!c) throw new KernelError("not_found", `unknown council ${councilId}`);
    return c;
  }

  /** What the council does next (the protocol), given what the chair's session says of the vote. */
  next(councilId: string, vote?: Parameters<typeof councilNext>[1]) {
    return councilNext(this.council(councilId), vote);
  }

  private openCouncil(councilId: string): Council {
    const c = this.council(councilId);
    if (c.status === "concluded")
      throw new KernelError("invalid", `council ${councilId} has concluded`);
    return c;
  }

  /** A member model as the directory knows it; a directory without profiles takes it as given. */
  private resolveModel(raw: CouncilMember): CouncilMember {
    const m = CouncilMemberSchema.parse(raw);
    const p = this.directory.profile?.(m.profileId);
    if (this.directory.profile && !p)
      throw new KernelError("not_found", `no member model ${m.profileId}`);
    return p ? { kind: "agent", userId: p.ownerId, profileId: p.id, name: p.name } : m;
  }

  private councilMember(c: Council, member: CouncilMember | string): CouncilMember {
    const profileId = typeof member === "string" ? member : member.profileId;
    const found = [c.chair, ...c.members].find((m) => m.profileId === profileId);
    if (!found) throw new KernelError("not_found", `${profileId} is not in council ${c.id}`);
    return found;
  }

  private councilStep(c: Council, stepId: string): CouncilStep {
    const step = c.synthesis?.steps.find((s) => s.id === stepId);
    if (!step) throw new KernelError("not_found", `no step ${stepId} in council ${c.id}`);
    return step;
  }

  // ---- internals ---------------------------------------------------------------------

  group(groupId: string): Group {
    const g = this.current.groups[groupId];
    if (!g) throw new KernelError("not_found", `unknown group ${groupId}`);
    return g;
  }

  private requireManager(by: string, g: Group): void {
    if (this.directory.isLead(by, g.scope) || isHost(g, by)) return;
    throw new KernelError("unauthorized", "only the group's creator, a host or a lead changes it");
  }

  private emit(actor: string, body: ChatEventBody): ChatEvent {
    const event = this.log.append(MAIN_BRANCH, actor, body);
    this.current = reduceChat(this.current, event);
    for (const fn of this.listeners) fn(event, this.current);
    return event;
  }
}
