/**
 * Nothing is told before it is stored. On a store whose writes reach the durable copy later
 * (a database behind the mirror's queue), what the server sends a client waits until every
 * write made so far is in the database: a websocket message through `durableSender`, the
 * answer to a request that changes something through `holdReply`. A process that dies then
 * loses only what nobody was told, and a client that was told can rely on it.
 *
 * A store that writes as it is called (a folder) has no `durable`, and both do nothing more
 * than send.
 */
import type { ServerResponse } from "node:http";
import type { LiveStore } from "./types.js";

/**
 * A sender that keeps the order it was called in: each message goes after the ones before it
 * and after the store has what it tells. On a store that writes as it is called this is `send`.
 */
export function durableSender(
  store: Pick<LiveStore, "durable">,
  send: (data: string) => void,
): DurableSender {
  if (!store.durable) return Object.assign((data: string) => send(data), { after: run });
  let last: Promise<void> = Promise.resolve();
  const out = (data: string) => {
    // Asked a turn later, not now: a host tells its clients of an event and only then
    // schedules the flush that holds it, and the question must come after that.
    last = last
      .then(() => store.durable?.() ?? undefined)
      .then(() => send(data))
      .catch(() => {});
  };
  const after = (then: () => void) => {
    last = last.then(then).catch(() => {});
  };
  return Object.assign(out, { after });
}

/** Send a message in order; `after` runs something (closing the socket) once all so far have gone. */
export type DurableSender = ((data: string) => void) & { after(then: () => void): void };

function run(then: () => void): void {
  then();
}

/** How long an answer waits for the database before the person is told to try again. */
export const REPLY_WAIT_MS = 10_000;

/** What a request is answered while the database is away. */
export const AWAY_MESSAGE = "The database is not answering. Try again in a moment.";

/**
 * Hold a response until the store has every write made so far, then send it as it was
 * written. When the store does not get there in `waitMs` (the database is away), the person
 * is answered 503 with Retry-After instead: the change is not confirmed, and they ask again.
 */
export function holdReply(
  res: ServerResponse,
  store: Pick<LiveStore, "durable">,
  waitMs = REPLY_WAIT_MS,
): void {
  if (!store.durable) return;
  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  let head: unknown[] | null = null;
  /** Once the route has ended its answer nothing more is taken, though it has not left yet. */
  let ended = false;
  const restore = () => {
    delete (res as { headersSent?: boolean }).headersSent;
    res.writeHead = writeHead as typeof res.writeHead;
    res.write = write as typeof res.write;
    res.end = end as typeof res.end;
  };
  // The routes ask `headersSent` to know whether an answer is already on its way.
  Object.defineProperty(res, "headersSent", {
    configurable: true,
    get: () => head !== null || ended,
  });
  res.writeHead = ((...args: unknown[]) => {
    if (!ended) head ??= args;
    return res;
  }) as typeof res.writeHead;
  // A body sent in pieces is not held: its head goes out with the first piece.
  res.write = ((...args: unknown[]) => {
    if (ended) return false;
    const kept = head;
    restore();
    if (kept) writeHead(...kept);
    return write(...args);
  }) as typeof res.write;
  res.end = ((...args: unknown[]) => {
    if (ended) return res;
    ended = true;
    const kept = head;
    const go = (stored: boolean) => {
      restore();
      if (stored) {
        if (kept) writeHead(...kept);
        end(...args);
        return;
      }
      writeHead(503, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "retry-after": "2",
      });
      end(JSON.stringify({ error: AWAY_MESSAGE }));
    };
    // Asked a turn later, for the same reason as in `durableSender`.
    queueMicrotask(() => {
      const wait = store.durable?.() ?? null;
      if (!wait) return go(true);
      let timer: NodeJS.Timeout | null = null;
      const late = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), waitMs);
      });
      void Promise.race([wait.then(() => true), late]).then((stored) => {
        if (timer) clearTimeout(timer);
        go(stored);
      });
    });
    return res;
  }) as typeof res.end;
}
