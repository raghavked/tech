/**
 * The rules of reaching a person when the app is closed (docs/30_notifications.md), kept apart
 * from the queue that applies them (reach.ts) so each can be read and tested alone:
 *
 * - what is sent at all (`waitsOn`): only a thing that waits on that person;
 * - what the notice says (`noticeText`): who, verb, what, and nothing of a private session;
 * - quiet hours (`quietEnd`): a start and an end in the person's own time zone;
 * - what a held batch says at the end (`summaryOf`);
 * - how long a failed send waits before the next try (`retryIn`), and when it is given up.
 */
import type { Notification, NotificationKind } from "./notify.js";

/**
 * Whether a notice is about a thing that waits on the person it was filed for: an approval
 * they can vote on, a plan to rate, a handoff offered to them, a question the desk asked them
 * by name, a mention, and the two a caller marks itself (`waits`): a spend limit that stopped
 * their own session, and an invitation to a private session. Progress, a finished turn, a
 * reminder of a thing already told and everything raised to leads stay in the inbox.
 */
export function waitsOn(n: Pick<Notification, "kind" | "tag" | "waits">): boolean {
  if (n.waits === true) return true;
  switch (n.kind) {
    case "approval":
      return n.tag.startsWith("approval:");
    case "plan":
      return n.tag.startsWith("plan:");
    case "handoff":
      return n.tag.startsWith("handoff:");
    case "question":
      return n.tag.startsWith("question:");
    case "mention":
      return n.tag.startsWith("mention:");
    default:
      return false;
  }
}

/** What leaves the server for one thing: the sentence, where it is, and where a click lands. */
export interface NoticeText {
  kind: NotificationKind;
  tag: string;
  /** `who verb what`, one sentence. */
  title: string;
  /** Where: the session's title. Empty for a mention or a question, and for a private session. */
  body: string;
  /** The web client's hash route and the deep link every shell understands. */
  route: string;
  link: string;
  /** The needs-you figure when the notice was filed, for the badge. */
  needsYou?: number;
  at: number;
}

const clip = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** A notice of a private session names nobody's work: what kind of thing waits, and that it is private. */
function privateTitle(n: Pick<Notification, "kind" | "tag" | "who" | "title">): string {
  if (n.tag.startsWith("invite:")) return clip(n.title, 180);
  if (n.kind === "approval") return `${n.who} wants your approval in a private session.`;
  if (n.kind === "plan") return `${n.who} proposes a plan in a private session.`;
  if (n.kind === "handoff") return `${n.who} offers you the baton in a private session.`;
  return "Something waits on you in a private session.";
}

/**
 * The text of a push or a mail for a notice. It is the sentence notify.ts shaped and the
 * session's title; never the body's free text (a chat message, a guard's reason), and for a
 * private session neither the title nor what the agent wants to do.
 */
export function noticeText(n: Notification, isPrivate: boolean): NoticeText {
  const ofSession = n.kind === "approval" || n.kind === "plan" || n.kind === "handoff";
  const where = ofSession ? clip(n.body.split(" · ")[0] ?? "", 120) : "";
  return {
    kind: n.kind,
    tag: n.tag,
    title: isPrivate ? privateTitle(n) : clip(n.title, 180),
    body: isPrivate ? "A private session" : where,
    route: n.route,
    link: n.link,
    ...(typeof n.needsYou === "number" ? { needsYou: n.needsYou } : {}),
    at: n.at,
  };
}

// ---- Quiet hours ------------------------------------------------------------------------

/** A person's quiet hours: off by default; the times are wall-clock times in `tz`. */
export interface QuietHours {
  on: boolean;
  /** "22:00" */
  start: string;
  /** "07:00" */
  end: string;
  /** An IANA time zone name, as the person's browser gives it. */
  tz: string;
}

export const NO_QUIET: QuietHours = { on: false, start: "22:00", end: "07:00", tz: "UTC" };

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

const minutesOf = (hhmm: string): number | null => {
  const m = hhmm.match(HHMM);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Whether a name is a time zone this runtime knows. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Quiet hours as a person may set them, or the sentence that says what is wrong. */
export function parseQuiet(raw: unknown, before: QuietHours): QuietHours | string {
  if (!raw || typeof raw !== "object") return "Quiet hours are a start, an end and a time zone.";
  const r = raw as Record<string, unknown>;
  const next: QuietHours = {
    on: typeof r.on === "boolean" ? r.on : before.on,
    start: typeof r.start === "string" ? r.start : before.start,
    end: typeof r.end === "string" ? r.end : before.end,
    tz: typeof r.tz === "string" ? r.tz : before.tz,
  };
  if (minutesOf(next.start) === null || minutesOf(next.end) === null)
    return "A time is written as hours and minutes, like 22:00.";
  if (!isTimeZone(next.tz)) return "That time zone is not one this server knows.";
  if (next.on && next.start === next.end) return "Quiet hours need a start and an end that differ.";
  return next;
}

/** The minute of the day it is in a time zone. */
function localMinutes(tz: string, now: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (num("hour") % 24) * 60 + num("minute");
}

/**
 * When the quiet hours `now` falls in end, in ms since the epoch; null when it is not quiet.
 * A window may cross midnight (22:00 to 07:00). The end is counted in minutes of the wall
 * clock, so across a clock change it may be an hour out; the queue asks again when it fires.
 */
export function quietEnd(q: QuietHours, now: number): number | null {
  if (!q.on) return null;
  const start = minutesOf(q.start);
  const end = minutesOf(q.end);
  if (start === null || end === null || start === end || !isTimeZone(q.tz)) return null;
  const m = localMinutes(q.tz, now);
  const quiet = start < end ? m >= start && m < end : m >= start || m < end;
  if (!quiet) return null;
  const left = (end - m + 1440) % 1440 || 1440;
  return Math.floor(now / 60_000) * 60_000 + left * 60_000;
}

// ---- A held batch -----------------------------------------------------------------------

const NOUN: Partial<Record<NotificationKind, [string, string]>> = {
  approval: ["approval", "approvals"],
  plan: ["plan to rate", "plans to rate"],
  handoff: ["handoff", "handoffs"],
  question: ["question", "questions"],
  mention: ["mention", "mentions"],
};

/** "2 approvals, 1 plan to rate, 1 mention": what a batch holds, in the order the kinds are listed. */
export function countsOf(items: Pick<NoticeText, "kind">[]): string {
  const counts = new Map<string, number>();
  for (const i of items) {
    const key = NOUN[i.kind] ? i.kind : "other";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const out: string[] = [];
  for (const [kind, n] of counts) {
    const [one, many] = NOUN[kind as NotificationKind] ?? ["other thing", "other things"];
    out.push(`${n} ${n === 1 ? one : many}`);
  }
  return out.join(", ");
}

/** The tag of a summary: one per person and device, so a later one replaces it. */
export const SUMMARY_TAG = "henosis:summary";

/** One notice for everything that was held: how many things wait, and of which kinds. */
export function summaryOf(items: NoticeText[], now: number): NoticeText {
  const n = items.length;
  const needs = items
    .map((i) => i.needsYou)
    .filter((x): x is number => typeof x === "number")
    .pop();
  return {
    kind: "followup",
    tag: SUMMARY_TAG,
    title: `${n} things wait on you.`,
    body: countsOf(items),
    route: "#/inbox",
    link: "henosis://inbox",
    ...(needs !== undefined ? { needsYou: needs } : {}),
    at: now,
  };
}

// ---- Retrying ---------------------------------------------------------------------------

/** A send that keeps failing is given up a day after the thing was told. */
export const GIVE_UP_MS = 24 * 60 * 60 * 1000;
const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 60 * 60 * 1000;

/** How long to wait before try number `attempts + 1`: 30 seconds, doubling, an hour at most. */
export function retryIn(attempts: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), LONGEST_RETRY_MS);
}

/** What a push service's answer means for the message and for the subscription. */
export type PushOutcome = "sent" | "gone" | "retry" | "refused";

export function outcomeOf(status: number): PushOutcome {
  if (status >= 200 && status < 300) return "sent";
  // The subscription no longer exists: the browser dropped it or the person turned it off there.
  if (status === 404 || status === 410) return "gone";
  if (status === 408 || status === 429 || status >= 500) return "retry";
  return "refused";
}

/** Mail waits this long for a device to be reached before it goes out. */
export const MAIL_AFTER_MS = 10 * 60 * 1000;
/** At most one mail to a person in this long; what comes meanwhile is one summary after it. */
export const MAIL_EVERY_MS = 15 * 60 * 1000;
