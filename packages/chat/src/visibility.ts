/**
 * Who may read what of an organisation's chat. The log is one chain for the whole
 * organisation; a person is sent only the part of it that is theirs:
 *
 * - everything of a group they are a member of: its messages, its read marks, its councils;
 * - of a group they are not in but may find (its scope says so, or they lead its scope): that
 *   it exists, its name and who is in it, never a message or a council;
 * - of a council, a private instruction only when they wrote it, own the model it was for, or
 *   own the chair's model. The room says "only you and the chair see it", and that is so on
 *   the wire, not only on the page.
 *
 * Pure functions over the folded state, so the host that fans events out and the route that
 * answers the folded state decide the same way.
 */
import type { Council } from "./council.js";
import type { ChatEvent } from "./events.js";
import { type ChatState, type Group, isMember } from "./state.js";

/** Whether a person who is not a member of a group may know it exists. */
export type Finds = (group: Group, userId: string) => boolean;

const NOBODY_FINDS: Finds = () => false;

/** Whether a person may read a private instruction of a council. */
export function seesInstruction(
  c: Pick<Council, "chair">,
  instruction: { by: string; member: { userId: string | null } },
  userId: string,
): boolean {
  return (
    instruction.by === userId || instruction.member.userId === userId || c.chair.userId === userId
  );
}

/**
 * Whether an event may be sent to a person, given the state after it. An event of nobody in
 * particular (the log's first) goes to everyone.
 */
export function eventVisible(
  state: ChatState,
  e: ChatEvent,
  userId: string | null,
  finds: Finds = NOBODY_FINDS,
): boolean {
  if (e.kind === "chat.created") return true;
  if (!userId) return false;
  if ("councilId" in e.payload) {
    const c = state.councils[e.payload.councilId];
    const g = c ? state.groups[c.groupId] : undefined;
    if (!c || !g || !isMember(g, userId)) return false;
    if (e.kind === "council.instructed") return seesInstruction(c, e.payload, userId);
    return true;
  }
  const g = state.groups[e.payload.groupId];
  if (!g) return false;
  switch (e.kind) {
    case "group.created":
      // The person who makes a group sees it made, a moment before they are its first member.
      return e.actor === userId || isMember(g, userId) || finds(g, userId);
    case "group.renamed":
    case "group.member.added":
    case "group.member.removed":
    case "group.role.set":
      return isMember(g, userId) || finds(g, userId);
    default:
      return isMember(g, userId);
  }
}

/**
 * Whether an event changes what a person may read of a group (they were added to it or taken
 * out of it), so that a list of events sent before it is no longer the right one and the
 * person is sent the log again. The person who makes a group is its first member and already
 * holds all of it.
 */
export function changesAccess(state: ChatState, e: ChatEvent, userId: string | null): boolean {
  if (!userId) return false;
  if (e.kind !== "group.member.added" && e.kind !== "group.member.removed") return false;
  const m = e.payload.member;
  if (m.kind !== "human" || m.userId !== userId) return false;
  if (e.kind === "group.member.removed") return true;
  const g = state.groups[e.payload.groupId];
  return !(g && g.createdBy === userId && g.members.length === 1 && g.lastMessageSeq < 0);
}

/** The events of a log a person may be sent, in order. */
export function visibleEvents(
  state: ChatState,
  events: readonly ChatEvent[],
  userId: string | null,
  finds: Finds = NOBODY_FINDS,
): ChatEvent[] {
  return events.filter((e) => eventVisible(state, e, userId, finds));
}

/** The folded state as a person may read it: the same rules as `eventVisible`, applied to the fold. */
export function viewChat(
  state: ChatState,
  userId: string | null,
  finds: Finds = NOBODY_FINDS,
): ChatState {
  const groups: ChatState["groups"] = {};
  const messages: ChatState["messages"] = {};
  const mine = new Set<string>();
  for (const g of Object.values(state.groups)) {
    const member = userId !== null && isMember(g, userId);
    if (!member && !(userId !== null && finds(g, userId))) continue;
    groups[g.id] = g;
    messages[g.id] = member ? (state.messages[g.id] ?? []) : [];
    if (member) mine.add(g.id);
  }
  const reads: ChatState["reads"] = {};
  for (const [who, byGroup] of Object.entries(state.reads)) {
    const kept = Object.fromEntries(Object.entries(byGroup).filter(([id]) => mine.has(id)));
    if (Object.keys(kept).length) reads[who] = kept;
  }
  const councils: ChatState["councils"] = {};
  for (const c of Object.values(state.councils ?? {})) {
    if (!userId || !mine.has(c.groupId)) continue;
    councils[c.id] = {
      ...c,
      instructions: c.instructions.filter((i) => seesInstruction(c, i, userId)),
    };
  }
  return { ...state, groups, messages, reads, councils };
}
