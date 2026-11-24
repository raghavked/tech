/**
 * What the chat pieces share (views/ChatView.tsx, src/chat/*): the live directory as a map, the
 * agent tile with its status dot, the people | agents stack with its seam, names for owners
 * and times, and the matched-letters renderer the pickers use.
 */
import {
  CHAT_TEXT_MAX,
  type ChatMember,
  type Group,
  isMember,
  memberKey,
  memberName,
} from "@henosis/chat";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import type { ChatDirectoryListing, Me } from "../api.js";
import { copy } from "../copy.js";
import { initials } from "../identity.js";
import { Avatar, STATUS } from "../ui.js";

export type DirAgent = ChatDirectoryListing["agents"][number];
/** The organisation's live sessions by session id; what a tile's dot and an owner line read. */
export type Live = Map<string, DirAgent>;

export function liveOf(directory: ChatDirectoryListing | null): Live {
  return new Map((directory?.agents ?? []).map((a) => [a.sessionId, a]));
}

export type StatusCls = "running" | "awaiting" | "blocked" | "paused" | "idle";

/** The dot's class for a session status; anything unknown or not live is idle. */
export function statusCls(status: string | null | undefined): StatusCls {
  switch (status) {
    case "running":
      return "running";
    case "awaiting_approval":
      return "awaiting";
    case "blocked":
      return "blocked";
    case "paused":
      return "paused";
    default:
      return "idle";
  }
}

export function statusWord(status: string | null | undefined): string {
  return STATUS[status ?? "offline"]?.label ?? STATUS.offline?.label ?? String(status ?? "");
}

/** Who owns and where: "Ana's agent" from the directory, or the project name alone. */
export function ownerLine(
  row: DirAgent | undefined,
  nameOf: (userId: string) => string,
  projectName: string,
): string {
  return row ? copy.chat.ownersAgent(nameOf(row.ownerId)) : projectName;
}

/** An agent as a tile: the squircle with two-cap initials and the status dot on its corner. */
export function AgentTile({
  id,
  title,
  status,
  size = "",
  className = "",
  withDot = true,
}: {
  id: string;
  title: string;
  status?: string | null;
  size?: "" | "xs" | "sm" | "md" | "lg";
  className?: string;
  withDot?: boolean;
}) {
  return (
    <span
      className={`avatar agent named${size ? ` ${size}` : ""}${className ? ` ${className}` : ""}`}
      title={`${title} · ${statusWord(status)}`}
      data-id={id}
    >
      {initials(title)}
      {withDot && <i className={`pr ${statusCls(status)}`} />}
    </span>
  );
}

/** A person's initials or the agent tile, from a member row. */
export function MemberAvatar({
  m,
  live,
  size = "",
  withDot = true,
}: {
  m: ChatMember;
  live: Live;
  size?: "" | "xs" | "sm" | "md" | "lg";
  withDot?: boolean;
}) {
  if (m.kind === "human") return <Avatar id={m.userId} name={memberName(m)} />;
  return (
    <AgentTile
      id={m.sessionId}
      title={memberName(m)}
      status={live.get(m.sessionId)?.live ?? null}
      size={size}
      withDot={withDot}
    />
  );
}

/**
 * People first, a hairline seam, then the agents with their status dots. `max` caps each kind;
 * the rest becomes a "+n" coin. The 2 px canvas seam around each agent tile keeps a dot off its
 * neighbour (groups-list fix).
 */
export function MemberStack({
  members,
  live,
  max = 4,
  size = "sm",
}: {
  members: readonly ChatMember[];
  live: Live;
  max?: number;
  size?: "" | "xs" | "sm";
}) {
  const people = members.filter((m) => m.kind === "human");
  const agents = members.filter((m) => m.kind === "agent");
  const morePeople = Math.max(0, people.length - max);
  const moreAgents = Math.max(0, agents.length - max);
  return (
    <span className={`stack mstack${size ? ` ${size}` : ""}`} aria-hidden="true">
      {people.slice(0, max).map((m) => (
        <MemberAvatar key={memberKey(m)} m={m} live={live} size={size} />
      ))}
      {morePeople > 0 && <span className="avatar more">+{morePeople}</span>}
      {people.length > 0 && agents.length > 0 && <span className="seam" />}
      {agents.slice(0, max).map((m) => (
        <MemberAvatar key={memberKey(m)} m={m} live={live} size={size} />
      ))}
      {moreAgents > 0 && <span className="avatar more">+{moreAgents}</span>}
    </span>
  );
}

export function Hash() {
  return <span className="hash">#</span>;
}

/** `text` with the first run that matches `q` in bold chocolate; the whole text when `q` is empty. */
export function Match({ text, q }: { text: string; q: string }): ReactNode {
  const needle = q.trim().toLowerCase();
  if (!needle) return text;
  const at = text.toLowerCase().indexOf(needle);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <b>{text.slice(at, at + needle.length)}</b>
      {text.slice(at + needle.length)}
    </>
  );
}

/** "Ana", "Ana and Cy", "Ana, Cy and Dee". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function nameOfIn(group: Group, directory: ChatDirectoryListing | null) {
  return (userId: string): string =>
    group.members.find(
      (m): m is ChatMember & { kind: "human" } => m.kind === "human" && m.userId === userId,
    )?.name ??
    directory?.people.find((p) => p.id === userId)?.name ??
    userId;
}

/**
 * May this person join the group on their own? What the New group sheet's scope cards say: a
 * group for the whole organisation takes anyone in it, a team's group takes the people on that
 * team, and a project's group is by invitation. Never true for a group they are already in.
 */
export function canJoin(g: Group, meId: string, me: Me | null, orgId: string): boolean {
  if (isMember(g, meId) || g.scope.projectId) return false;
  if (!g.scope.teamId) return true;
  return (me?.projects ?? []).some((p) => p.orgId === orgId && p.teamId === g.scope.teamId);
}

// ---- sheets and drawers ----------------------------------------------------------------------

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** What Tab can reach inside `el`, in order: enabled, in the layout, not a tabindex of -1. */
export function tabStops(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (x) => x.tabIndex >= 0 && x.getClientRects().length > 0,
  );
}

/**
 * Where Tab goes from `at` inside a trap of `stops`: round to the other end from the last (or
 * the first, going back), and to an end when focus is outside the trap. Null leaves the key to
 * the browser. Pure, for the tests.
 */
export function trapStep(stops: number, at: number, back: boolean): number | null {
  if (stops === 0) return null;
  if (at < 0) return back ? stops - 1 : 0;
  if (back && at === 0) return stops - 1;
  if (!back && at === stops - 1) return 0;
  return null;
}

/**
 * A modal sheet's keyboard (the New group and Convene sheets): focus moves into the dialog when
 * it opens (the field marked `data-autofocus`, else the dialog itself), Tab stays inside,
 * Escape closes, and focus goes back to whatever opened it when the sheet closes.
 */
export function useModal(box: RefObject<HTMLElement | null>, onClose: () => void): void {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const el = box.current;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (el?.querySelector<HTMLElement>("[data-autofocus]") ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      // Another dialog opened over this one (the palette, the shortcuts): the key is its own.
      const active = document.activeElement;
      const over = active?.closest('[role="dialog"][aria-modal="true"]');
      if (over && over !== el) return;
      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        e.preventDefault();
        close.current();
        return;
      }
      if (e.key !== "Tab" || !el) return;
      const stops = tabStops(el);
      const to = trapStep(
        stops.length,
        stops.findIndex((x) => x === active),
        e.shiftKey,
      );
      if (to === null) return;
      e.preventDefault();
      stops[to]?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (before?.isConnected) before.focus();
    };
  }, [box]);
}

/**
 * A drawer beside the page (the members drawer, the council's members panel): Escape closes it
 * unless something nearer took the key (an open menu, a sheet over the page), and focus goes
 * back to the button that opened it when the drawer's own focus is lost with it.
 */
export function useDrawerKeys(onClose: () => void): void {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      close.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const active = document.activeElement;
      if (before?.isConnected && (!active || active === document.body)) before.focus();
    };
  }, []);
}

/**
 * An inline confirm row (the members drawer's Remove, the council's End): focus moves to its
 * safe answer (the button marked `data-keep`) when it opens, Escape takes that answer, and
 * when the row closes focus goes back to the button that asked, or to the nearest
 * `data-focus-home` when that button went with the thing confirmed.
 */
export function Confirm({
  label,
  className = "",
  onKeep,
  children,
}: {
  /** The question, as the alert dialog's accessible name. */
  label: string;
  className?: string;
  onKeep: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const keep = useRef(onKeep);
  useEffect(() => {
    keep.current = onKeep;
  }, [onKeep]);
  useEffect(() => {
    const el = box.current;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const home = el?.closest<HTMLElement>("[data-focus-home]") ?? null;
    el?.querySelector<HTMLElement>("[data-keep]")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // The key stops here: the drawer or the page behind the question stays as it is.
      e.preventDefault();
      e.stopPropagation();
      keep.current();
    };
    el?.addEventListener("keydown", onKey);
    return () => {
      el?.removeEventListener("keydown", onKey);
      const active = document.activeElement;
      if (active && active !== document.body) return;
      if (before?.isConnected) before.focus();
      else home?.focus();
    };
  }, []);
  return (
    <div
      ref={box}
      className={`confirm${className ? ` ${className}` : ""}`}
      role="alertdialog"
      aria-label={label}
    >
      {children}
    </div>
  );
}

// ---- drafts ----------------------------------------------------------------------------------

/** How many characters a message, a council task or a private instruction holds (the wire's limit). */
export const TEXT_MAX = CHAT_TEXT_MAX;

/**
 * A draft leaves its box when it is sent and comes back if the server refuses it. `landed`
 * changes when the person's own words arrive in the log; `errors` is the client's error list,
 * a new array for every error. Returns what to call with the text as it is sent.
 */
export function useSentDraft(
  landed: number,
  errors: readonly string[],
  restore: (text: string) => void,
): (text: string) => void {
  const sent = useRef<string | null>(null);
  const seen = useRef({ landed, errors });
  useEffect(() => {
    const was = seen.current;
    seen.current = { landed, errors };
    const text = sent.current;
    if (text === null) return;
    if (landed !== was.landed) {
      sent.current = null;
      return;
    }
    if (errors !== was.errors && errors.length > 0) {
      sent.current = null;
      restore(text);
    }
  }, [landed, errors, restore]);
  return (text: string) => {
    sent.current = text;
  };
}

/**
 * The line under a box whose text is over the limit; nothing while it fits. `say` words it for
 * what the box holds (a message unless told otherwise).
 */
export function TooLong({
  text,
  say = copy.chat.tooLong,
}: {
  text: string;
  say?: (max: number, now: number) => string;
}) {
  const n = text.trim().length;
  if (n <= TEXT_MAX) return null;
  return (
    <span className="small danger toolong" role="status">
      {say(TEXT_MAX, n)}
    </span>
  );
}

/**
 * New words for a screen reader: one visually hidden polite region that says the latest line
 * ("Bo: shall we ship?") when `id` changes after the first render. The streams keep their own
 * roles; this region is the only thing announced.
 */
export function Announce({ id, text }: { id: string | null; text: string }) {
  const first = useRef(id);
  const [said, setSaid] = useState("");
  useEffect(() => {
    if (id === first.current) return;
    first.current = id;
    setSaid(text);
  }, [id, text]);
  return (
    <div className="sr-only" role="log" aria-live="polite" aria-relevant="additions text">
      {said}
    </div>
  );
}

// ---- time ------------------------------------------------------------------------------------

export function dayOf(at: number): string {
  return at ? new Date(at).toDateString() : "";
}

export function dayLabel(at: number): string {
  if (!at) return "";
  const d = new Date(at);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return copy.chat.today;
  if (d.toDateString() === yesterday.toDateString()) return copy.chat.yesterday;
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

export function timeOf(at: number): string {
  return at
    ? new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : "";
}

/** The list's time slot: "now", "4 min", "09:41", "Yesterday", "Mon". */
export function ago(at: number, now = Date.now()): string {
  if (!at) return "";
  const diff = now - at;
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min`;
  const d = new Date(at);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return timeOf(at);
  const yesterday = new Date(now - 86_400_000);
  if (d.toDateString() === yesterday.toDateString()) return copy.chat.yesterday;
  if (diff < 6 * 86_400_000) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
