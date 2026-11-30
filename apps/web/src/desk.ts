/**
 * The desk in the client (docs/25_desk_and_followups.md): the shapes the server answers
 * (packages/server/src/deskApi.ts) and the calls. The desk is the workspace's own agent: it is
 * asked from the home page and by `@desk` in any group, it asks a named person when the record
 * lacks an answer, and it reminds people of what waits on them.
 */
import type { ChatMember, MessageAuthor } from "@henosis/chat";
import { getJson, type Notification, sendJson } from "./api.js";

/** The author the server records the desk's messages under (packages/chat `DESK_AUTHOR`). */
export const DESK_AUTHOR = { projectId: "~desk", sessionId: "desk" } as const;

export function isDesk(a: MessageAuthor): boolean {
  return (
    a.kind === "agent" &&
    a.projectId === DESK_AUTHOR.projectId &&
    a.sessionId === DESK_AUTHOR.sessionId
  );
}

/** The desk as the `@` completion and the mention marks know it: in every group, a member of none. */
export const DESK_MEMBER: ChatMember = { kind: "agent", ...DESK_AUTHOR, title: "desk" };

/** A group's members with the desk after them, for completing and marking `@desk`. */
export function withDesk(members: readonly ChatMember[]): ChatMember[] {
  return [...members, DESK_MEMBER];
}

export interface DeskSource {
  n: number;
  kind: string;
  label: string;
  where: string;
  route: string;
  snippet: string;
}

export interface DeskAnswer {
  found: boolean;
  text: string;
  sources: DeskSource[];
  by: "record" | "model";
  asked: { questionId: string; to: string; toName: string; why: string } | null;
}

export interface DeskQuestion {
  id: string;
  to: string;
  toName: string;
  question: string;
  why: string;
  asker: { userId: string; name: string };
  from: "desk" | "agent";
  at: number;
  place: string;
  route: string;
  canRemember: boolean;
}

export interface FollowupPolicy {
  enabled: boolean;
  firstHours: number;
  secondHours: number;
  leadHours: number;
  workingHours: boolean;
  utcOffsetMinutes: number;
  weeklyDigest: boolean;
}

export interface StaleItem {
  key: string;
  kind: "approval" | "plan" | "question" | "mention" | "blocked";
  what: string;
  where: string;
  route: string;
  on: { id: string; name: string }[];
  since: number;
  hours: number;
  reminded: { who: string; name: string; at: number; step: number }[];
  snoozedUntil: number | null;
  notMine: boolean;
}

export interface FollowupsView {
  policy: FollowupPolicy;
  canEdit: boolean;
  /** What waits on me past the first threshold. */
  mine: StaleItem[];
  /** For a lead: what is stale across the workspace, and who was reminded. */
  stale: StaleItem[];
}

export interface PrivacyView {
  private: boolean;
  ownerId: string | null;
  shared: { id: string; name: string }[];
  canChange: boolean;
  people: { id: string; name: string }[];
}

const path = (userId: string, org: string, rest: string) =>
  `/api/desk/${encodeURIComponent(org)}/${rest}?user=${encodeURIComponent(userId)}`;
const privacyPath = (userId: string, projectId: string, sessionId: string) =>
  `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/privacy?user=${encodeURIComponent(userId)}`;

export const deskApi = {
  ask: (userId: string, org: string, question: string) =>
    sendJson<DeskAnswer>("POST", path(userId, org, "ask"), { question }),
  questions: (userId: string, org: string) =>
    getJson<{ toMe: DeskQuestion[]; mine: DeskQuestion[] }>(path(userId, org, "questions")),
  answer: (userId: string, org: string, id: string, answer: string, remember: boolean) =>
    sendJson<{ ok: true; remembered: boolean }>(
      "POST",
      path(userId, org, `questions/${encodeURIComponent(id)}/answer`),
      { answer, remember },
    ),
  followups: (userId: string, org: string) =>
    getJson<FollowupsView>(path(userId, org, "followups")),
  setFollowups: (userId: string, org: string, policy: Partial<FollowupPolicy>) =>
    sendJson<FollowupsView>("PUT", path(userId, org, "followups"), policy),
  act: (userId: string, org: string, key: string, action: "snooze" | "notMine") =>
    sendJson<FollowupsView>("POST", path(userId, org, "followups/act"), { key, action }),
  sweep: (userId: string, org: string) =>
    sendJson<FollowupsView & { sent: number }>("POST", path(userId, org, "followups/sweep"), {}),
  digest: (userId: string, org: string, projectId: string) =>
    sendJson<{ text: string; groupId: string | null }>("POST", path(userId, org, "digest"), {
      projectId,
    }),
  privacy: (userId: string, projectId: string, sessionId: string) =>
    getJson<PrivacyView>(privacyPath(userId, projectId, sessionId)),
  setPrivacy: (
    userId: string,
    projectId: string,
    sessionId: string,
    body: { private?: boolean; shared?: string[] },
  ) => sendJson<PrivacyView>("PUT", privacyPath(userId, projectId, sessionId), body),
};

/**
 * An inbox item the desk's own cards show (a question with its answer box, a reminder with
 * Snooze and Not mine): the list under them leaves it out, so nothing is on the page twice.
 */
export function isDeskCard(n: Pick<Notification, "kind">): boolean {
  return n.kind === "question" || n.kind === "followup";
}

/**
 * The desk's message in a group, split into what it said and the sources it named. The server
 * writes each source as `[n] label <#/route>` on a line of its own after "Sources:".
 */
export function parseDeskMessage(text: string): {
  body: string;
  sources: { n: number; label: string; route: string }[];
} {
  const at = text.indexOf("\n\nSources:\n");
  if (at < 0) return { body: text, sources: [] };
  const sources: { n: number; label: string; route: string }[] = [];
  for (const line of text.slice(at + 11).split("\n")) {
    const m = line.match(/^\[(\d+)\] (.+) <(#\/[^>\s]*)>$/);
    if (m) sources.push({ n: Number(m[1]), label: m[2] as string, route: m[3] as string });
  }
  return { body: text.slice(0, at), sources };
}

/** How long something has waited, in the words the reminders use. */
export function waitedWords(hours: number, working: boolean): string {
  if (hours < 1) return "under an hour";
  const day = working ? 8 : 24;
  if (hours < day * 2) return `${Math.round(hours)} ${working ? "working " : ""}hours`;
  return `${Math.round(hours / day)} ${working ? "working " : ""}days`;
}
