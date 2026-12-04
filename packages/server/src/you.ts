/**
 * What waits on one person, as three figures: their unread inbox, the glance's needs-you
 * number and their unread chat. A tab used to ask for each of the three every ten seconds;
 * now the server says so on the socket the tab already holds, when one of them changes for
 * that person and at most once a second, and `GET /api/you` answers the same figures for a
 * tab that holds no socket.
 *
 * A figure is a count; its mark changes whenever what is behind it does, also when the count
 * stays what it was (one item read and another filed), so a client reads the list again only
 * when its mark moved.
 *
 * The feed keeps nothing a restart needs: a socket that dials again asks again and is told
 * the figures as they are.
 */
import { createHash } from "node:crypto";

export type YouTopic = "inbox" | "glance" | "chat";
export const YOU_TOPICS: readonly YouTopic[] = ["inbox", "glance", "chat"];

/** One figure: the count a badge shows, and what it is a count of, to be hashed into its mark. */
export interface YouFigure {
  count: number;
  /** Anything JSON can hold; two readings with the same `of` are the same to a client. */
  of: unknown;
}

export interface YouFigures {
  inbox: number;
  glance: number;
  chat: number;
  marks: Record<YouTopic, string>;
}

/** The message a socket is sent. */
export type YouMessage = { type: "you" } & YouFigures;

export interface YouFeedOptions {
  /** One figure of one person, read now. */
  read: (userId: string, topic: YouTopic) => YouFigure;
  /** Whether a person is told of what happens in an organisation (on a one-org server, everyone). */
  inOrg: (userId: string, orgId: string) => boolean;
  /** The least time between two messages to one person. */
  everyMs?: number | undefined;
  /** How long a change waits for the ones that come with it before the figures are read. */
  settleMs?: number | undefined;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
}

interface Watched {
  sockets: Set<(message: YouMessage) => void>;
  last: YouFigures;
  dirty: Set<YouTopic>;
  sentAt: number;
  timer: NodeJS.Timeout | null;
}

export const YOU_EVERY_MS = 1000;
const SETTLE_MS = 30;

const markOf = (figure: YouFigure): string =>
  createHash("sha256")
    .update(JSON.stringify([figure.count, figure.of]))
    .digest("hex")
    .slice(0, 12);

export class YouFeed {
  private readonly watched = new Map<string, Watched>();
  /** Organisations something happened in since the last sweep, with what it may have changed. */
  private readonly stirred = new Map<string, Set<YouTopic>>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweptAt = 0;
  private readonly everyMs: number;
  private readonly settleMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: YouFeedOptions) {
    this.everyMs = opts.everyMs ?? YOU_EVERY_MS;
    this.settleMs = opts.settleMs ?? SETTLE_MS;
    this.now = opts.now ?? Date.now;
  }

  /** How many people have a socket that listens. */
  get people(): number {
    return this.watched.size;
  }

  private readOne(userId: string, topic: YouTopic): { count: number; mark: string } {
    try {
      const figure = this.opts.read(userId, topic);
      return { count: figure.count, mark: markOf(figure) };
    } catch (err) {
      this.opts.log?.(
        `you: ${topic} of ${userId} not read: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { count: 0, mark: "" };
    }
  }

  /** The three figures of a person as they are now (the route's answer, a socket's first message). */
  figures(userId: string): YouFigures {
    const inbox = this.readOne(userId, "inbox");
    const glance = this.readOne(userId, "glance");
    const chat = this.readOne(userId, "chat");
    return {
      inbox: inbox.count,
      glance: glance.count,
      chat: chat.count,
      marks: { inbox: inbox.mark, glance: glance.mark, chat: chat.mark },
    };
  }

  /**
   * A socket of a person listens: it is told the figures at once, and again whenever one
   * changes. Call what this returns when the socket closes.
   */
  attach(userId: string, send: (message: YouMessage) => void): () => void {
    let w = this.watched.get(userId);
    const figures = this.figures(userId);
    if (!w) {
      w = { sockets: new Set(), last: figures, dirty: new Set(), sentAt: 0, timer: null };
      this.watched.set(userId, w);
    } else w.last = figures;
    w.sockets.add(send);
    send({ type: "you", ...figures });
    const held = w;
    return () => {
      held.sockets.delete(send);
      if (held.sockets.size > 0 || this.watched.get(userId) !== held) return;
      if (held.timer) clearTimeout(held.timer);
      this.watched.delete(userId);
    };
  }

  /** Something may have changed for a person. Nobody listening for them: nothing is done. */
  touch(userId: string, topic?: YouTopic): void {
    const w = this.watched.get(userId);
    if (!w) return;
    if (topic) w.dirty.add(topic);
    else for (const t of YOU_TOPICS) w.dirty.add(t);
    if (w.timer) return;
    const wait = Math.max(this.settleMs, w.sentAt + this.everyMs - this.now());
    w.timer = setTimeout(() => {
      w.timer = null;
      this.tell(userId, w);
    }, wait);
    w.timer.unref();
  }

  /**
   * Something happened in an organisation that may have changed a figure of anyone in it (a
   * session event moves the glance of everyone who reads the project). The people listening
   * are looked through at most once per `everyMs`, however many events there were.
   */
  touchOrg(orgId: string, topic: YouTopic): void {
    if (this.watched.size === 0) return;
    let topics = this.stirred.get(orgId);
    if (!topics) {
      topics = new Set();
      this.stirred.set(orgId, topics);
    }
    topics.add(topic);
    if (this.sweepTimer) return;
    const wait = Math.max(this.settleMs, this.sweptAt + this.everyMs - this.now());
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      this.sweep();
    }, wait);
    this.sweepTimer.unref();
  }

  private sweep(): void {
    this.sweptAt = this.now();
    const stirred = [...this.stirred];
    this.stirred.clear();
    for (const userId of this.watched.keys())
      for (const [orgId, topics] of stirred) {
        let inOrg = false;
        try {
          inOrg = this.opts.inOrg(userId, orgId);
        } catch {
          inOrg = false;
        }
        if (inOrg) for (const topic of topics) this.touch(userId, topic);
      }
  }

  /** Read what was touched and tell the person's sockets when a mark moved. */
  private tell(userId: string, w: Watched): void {
    if (this.watched.get(userId) !== w) return;
    const next: YouFigures = { ...w.last, marks: { ...w.last.marks } };
    for (const topic of w.dirty) {
      const read = this.readOne(userId, topic);
      next[topic] = read.count;
      next.marks[topic] = read.mark;
    }
    w.dirty.clear();
    const moved = YOU_TOPICS.some((t) => next.marks[t] !== w.last.marks[t]);
    if (!moved) return;
    w.last = next;
    w.sentAt = this.now();
    const message: YouMessage = { type: "you", ...next };
    for (const send of [...w.sockets]) {
      try {
        send(message);
      } catch {
        /* a socket that closed under us is taken out by its own close */
      }
    }
  }

  close(): void {
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    for (const w of this.watched.values()) if (w.timer) clearTimeout(w.timer);
    this.watched.clear();
    this.stirred.clear();
  }
}
