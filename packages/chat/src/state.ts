/** Chat state: the fold of an organisation's chat log. Pure and total, like the session reducer. */
import { Draft } from "@henosis/kernel";
import { type Council, reduceCouncils } from "./council.js";
import {
  type ChatEvent,
  type ChatMember,
  type ChatScope,
  type Mention,
  memberKey,
  sameMember,
} from "./events.js";

export interface Group {
  id: string;
  name: string;
  scope: ChatScope;
  purpose: string;
  members: ChatMember[];
  /** User id of the person who created it; they manage members beside the leads. */
  createdBy: string;
  /** People the creator (or a lead) handed the keys to: they add, remove and rename as well. */
  hosts: string[];
  createdSeq: number;
  /** Seq of the last event that touched this group (a message, a member, a rename). */
  lastSeq: number;
  /** Seq of the last message in the group, or -1 when none yet. */
  lastMessageSeq: number;
}

export type MessageAuthor =
  | { kind: "human"; userId: string }
  | { kind: "agent"; projectId: string; sessionId: string };

export interface Message {
  id: string;
  groupId: string;
  seq: number;
  at: number;
  author: MessageAuthor;
  text: string;
  mentions: Mention[];
  replyTo: string | null;
  /** The agent turn a reply came from; null for a human message. */
  turn: number | null;
}

export interface ChatState {
  orgId: string;
  head: string | null;
  seq: number;
  groups: Record<string, Group>;
  messages: Record<string, Message[]>;
  /** userId -> groupId -> seq of the last event the person has read. */
  reads: Record<string, Record<string, number>>;
  /** The councils convened in the organisation's groups, by council id (docs/19_council.md). */
  councils: Record<string, Council>;
}

export function initialChatState(): ChatState {
  return { orgId: "", head: null, seq: -1, groups: {}, messages: {}, reads: {}, councils: {} };
}

/** Fold one event. Returns a new state; the input is not changed and shares what the event left alone. */
export function reduceChat(prev: ChatState, e: ChatEvent): ChatState {
  return applyChat(new Draft(), prev, e);
}

/**
 * One event through a draft (kernel `Draft`): `reduceChat` gives each event its own, so the
 * state before stays as it was; `foldChat` gives a whole log one, so n events cost one copy of
 * what they touch, not n copies of the state.
 */
function applyChat(d: Draft, prev: ChatState, e: ChatEvent): ChatState {
  const s = d.own(prev);
  s.head = e.id;
  s.seq = e.seq;
  // A log written before councils existed folds without the field.
  if (!s.councils) s.councils = d.fresh({});
  if (e.kind.startsWith("council.") && reduceCouncils(d.at(s, "councils"), e, d)) {
    const councilId = "councilId" in e.payload ? e.payload.councilId : null;
    const groupId = councilId ? s.councils[councilId]?.groupId : undefined;
    if (groupId && s.groups[groupId]) d.at(d.at(s, "groups"), groupId).lastSeq = e.seq;
    return s;
  }
  /** The group an event names, writable; null when the chat has no such group. */
  const group = (groupId: string): Group | null =>
    s.groups[groupId] ? d.at(d.at(s, "groups"), groupId) : null;
  /** The group's messages, writable. */
  const messagesOf = (groupId: string): Message[] => {
    const all = d.at(s, "messages");
    if (!all[groupId]) all[groupId] = d.fresh([]);
    return d.at(all, groupId);
  };
  /** What one person has read, writable. */
  const readsOf = (userId: string): Record<string, number> => {
    const all = d.at(s, "reads");
    if (!all[userId]) all[userId] = d.fresh({});
    return d.at(all, userId);
  };
  switch (e.kind) {
    case "chat.created":
      s.orgId = e.payload.orgId;
      break;
    case "group.created":
      d.at(s, "groups")[e.payload.groupId] = d.fresh({
        id: e.payload.groupId,
        name: e.payload.name,
        scope: e.payload.scope,
        purpose: e.payload.purpose,
        members: [],
        createdBy: e.actor,
        hosts: [],
        createdSeq: e.seq,
        lastSeq: e.seq,
        lastMessageSeq: -1,
      });
      d.at(s, "messages")[e.payload.groupId] = d.fresh([]);
      break;
    case "group.member.added": {
      const g = group(e.payload.groupId);
      if (!g) break;
      const members = d.at(g, "members");
      const i = members.findIndex((m) => sameMember(m, e.payload.member));
      if (i >= 0) members[i] = e.payload.member;
      else members.push(e.payload.member);
      g.lastSeq = e.seq;
      break;
    }
    case "group.member.removed": {
      const g = group(e.payload.groupId);
      if (!g) break;
      const gone = e.payload.member;
      g.members = g.members.filter((m) => !sameMember(m, gone));
      if (gone.kind === "human") g.hosts = g.hosts.filter((h) => h !== gone.userId);
      g.lastSeq = e.seq;
      break;
    }
    case "group.role.set": {
      const g = group(e.payload.groupId);
      if (!g) break;
      // `filter` makes a new list, so adding to it changes nothing an earlier state holds.
      g.hosts = g.hosts.filter((h) => h !== e.payload.userId);
      if (e.payload.role === "host") g.hosts.push(e.payload.userId);
      g.lastSeq = e.seq;
      break;
    }
    case "group.renamed": {
      const g = group(e.payload.groupId);
      if (!g) break;
      g.name = e.payload.name;
      if (e.payload.purpose !== undefined) g.purpose = e.payload.purpose;
      g.lastSeq = e.seq;
      break;
    }
    case "message.posted": {
      const g = group(e.payload.groupId);
      if (!g) break;
      messagesOf(g.id).push({
        id: e.payload.messageId,
        groupId: g.id,
        seq: e.seq,
        at: e.payload.at,
        author: { kind: "human", userId: e.actor },
        text: e.payload.text,
        mentions: e.payload.mentions,
        replyTo: e.payload.replyTo ?? null,
        turn: null,
      });
      g.lastSeq = e.seq;
      g.lastMessageSeq = e.seq;
      // Your own message never counts as unread for you.
      readsOf(e.actor)[g.id] = e.seq;
      break;
    }
    case "message.agent.replied": {
      const g = group(e.payload.groupId);
      if (!g) break;
      messagesOf(g.id).push({
        id: e.payload.messageId,
        groupId: g.id,
        seq: e.seq,
        at: e.payload.at,
        author: {
          kind: "agent",
          projectId: e.payload.projectId,
          sessionId: e.payload.sessionId,
        },
        text: e.payload.text,
        mentions: [],
        replyTo: e.payload.inReplyTo,
        turn: e.payload.turn,
      });
      g.lastSeq = e.seq;
      g.lastMessageSeq = e.seq;
      break;
    }
    case "group.read": {
      const r = readsOf(e.actor);
      r[e.payload.groupId] = Math.max(r[e.payload.groupId] ?? -1, e.payload.seq);
      break;
    }
  }
  return s;
}

/** Fold a log, onto `from` when given (which is not changed). One draft for the whole log. */
export function foldChat(events: readonly ChatEvent[], from?: ChatState): ChatState {
  const d = new Draft();
  let s = from ?? initialChatState();
  for (const e of events) s = applyChat(d, s, e);
  return s;
}

/** Is this person a member of the group? */
export function isMember(g: Group, userId: string): boolean {
  return g.members.some((m) => m.kind === "human" && m.userId === userId);
}

/** Creator, host or member: the word the drawer's role chip shows; null for someone outside. */
export function roleOf(g: Group, userId: string): "creator" | "host" | "member" | null {
  if (!isMember(g, userId)) return null;
  if (g.createdBy === userId) return "creator";
  return g.hosts.includes(userId) ? "host" : "member";
}

/**
 * The creator and the hosts: who may add, remove and rename inside the group itself. Only
 * while they are in it: a creator who left manages nothing from outside.
 */
export function isHost(g: Group, userId: string): boolean {
  return isMember(g, userId) && (g.createdBy === userId || g.hosts.includes(userId));
}

/**
 * Who the group is handed to when `leaving` goes: nobody while a creator or a host stays;
 * otherwise the person who has been in it longest. Null when nobody needs naming.
 */
export function successorOf(g: Group, leaving: string): string | null {
  if (!isHost(g, leaving)) return null;
  const rest = g.members.flatMap((m) =>
    m.kind === "human" && m.userId !== leaving ? [m.userId] : [],
  );
  if (rest.some((id) => id === g.createdBy || g.hosts.includes(id))) return null;
  return rest[0] ?? null;
}

/** Is this name already a group's name in the organisation? Case and surrounding space do not count. */
export function nameTaken(s: ChatState, name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n) return false;
  return Object.values(s.groups).some((g) => g.name.trim().toLowerCase() === n);
}

/** Is this session a member of the group? */
export function hasAgent(g: Group, projectId: string, sessionId: string): boolean {
  return g.members.some(
    (m) => m.kind === "agent" && m.projectId === projectId && m.sessionId === sessionId,
  );
}

/** The groups a person belongs to, most recently active first. */
export function groupsOf(s: ChatState, userId: string): Group[] {
  return Object.values(s.groups)
    .filter((g) => isMember(g, userId))
    .sort((a, b) => b.lastSeq - a.lastSeq);
}

/** Messages in a group this person has not read, excluding their own. */
export function unreadIn(s: ChatState, userId: string, groupId: string): number {
  const read = s.reads[userId]?.[groupId] ?? -1;
  return (s.messages[groupId] ?? []).filter(
    (m) => m.seq > read && !(m.author.kind === "human" && m.author.userId === userId),
  ).length;
}

/** Unread messages per group the person belongs to. */
export function unreadByGroup(s: ChatState, userId: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const g of groupsOf(s, userId)) out[g.id] = unreadIn(s, userId, g.id);
  return out;
}

/** Unread messages across every group the person belongs to. */
export function unreadCount(s: ChatState, userId: string): number {
  let n = 0;
  for (const v of Object.values(unreadByGroup(s, userId))) n += v;
  return n;
}

export { memberKey };
