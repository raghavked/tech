/**
 * What waits on the person, said by the server in place of three polls. The inbox, the
 * glance and the unread chat each used to ask every ten seconds. Now every socket the tab
 * holds (a session, a project, a chat) asks once to be told (`{"type":"you"}`), and the
 * server answers with three figures and a mark for each, again whenever one changes. A list
 * is read again only when its mark moved.
 *
 * A tab that holds no socket asks `GET /api/you` for the same figures, seldom, and reads a
 * list again on the same rule. Every storage and network call is guarded.
 */
import { api } from "./api.js";

export type YouTopic = "inbox" | "glance" | "chat";
const TOPICS: readonly YouTopic[] = ["inbox", "glance", "chat"];

export interface YouFigures {
  inbox: number;
  glance: number;
  chat: number;
  marks: Record<YouTopic, string>;
}

/** How often a tab with no socket asks for the figures. */
export const YOU_FALLBACK_MS = 15_000;
const ASK = '{"type":"you"}';

const readers = new Map<YouTopic, () => void>();
const live = new Set<WebSocket>();
let marks: Record<YouTopic, string> | null = null;
let userId: string | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

function isFigures(v: unknown): v is YouFigures {
  const m = (v as YouFigures | null)?.marks;
  return typeof m === "object" && m !== null && TOPICS.every((t) => typeof m[t] === "string");
}

/** Take a reading: the lists whose mark moved since the last one are read again. */
export function applyYou(figures: unknown): YouTopic[] {
  if (!isFigures(figures)) return [];
  const moved = TOPICS.filter((t) => !marks || marks[t] !== figures.marks[t]);
  marks = { ...figures.marks };
  for (const t of moved) {
    try {
      readers.get(t)?.();
    } catch {
      // A reader that fails reads again at its next mark.
    }
  }
  return moved;
}

/** Whether a socket that is open has said the figures: the server tells this tab by itself. */
export function youLive(): boolean {
  for (const ws of live) {
    if (ws.readyState === 1) return true;
    live.delete(ws);
  }
  return false;
}

/**
 * A socket just said who it is (its join or subscription went out): ask to be told what
 * waits on that person, and listen for the answer beside the client's own messages.
 */
export function youOnSocket(ws: WebSocket): void {
  // A stand-in socket in a test has no listeners to add.
  if (typeof ws.addEventListener !== "function") return;
  try {
    ws.send(ASK);
  } catch {
    return;
  }
  ws.addEventListener("message", (m: MessageEvent) => {
    const data = typeof m.data === "string" ? m.data : "";
    if (!data.startsWith('{"type":"you"')) return;
    try {
      const figures: unknown = JSON.parse(data);
      if (!isFigures(figures)) return;
      live.add(ws);
      applyYou(figures);
    } catch {
      // Not a reading.
    }
  });
  ws.addEventListener("close", () => {
    live.delete(ws);
  });
}

function ask(): void {
  const who = userId;
  if (!who || youLive()) return;
  api
    .you(who)
    .then((figures) => {
      if (userId === who && !youLive()) applyYou(figures);
    })
    .catch(() => {
      // The next round asks again.
    });
}

/**
 * A list (the inbox, the glance, the unread chat) is on screen for a person: `read` is
 * called whenever the server says it changed. Returns what stops that.
 */
export function watchYou(topic: YouTopic, who: string, read: () => void): () => void {
  if (userId !== who) {
    userId = who;
    marks = null;
  }
  readers.set(topic, read);
  if (!timer) timer = setInterval(ask, YOU_FALLBACK_MS);
  return () => {
    if (readers.get(topic) === read) readers.delete(topic);
    if (readers.size > 0 || !timer) return;
    clearInterval(timer);
    timer = null;
  };
}

/** For tests: forget everything. */
export function resetYou(): void {
  readers.clear();
  live.clear();
  marks = null;
  userId = null;
  if (timer) clearInterval(timer);
  timer = null;
}
