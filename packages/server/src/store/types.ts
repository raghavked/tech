/**
 * The storage seam. Every edition keeps the same logs (sessions, project ledgers, org memory,
 * org chat) and the same documents (orgs, users, push subscriptions); what differs is where.
 * Starter keeps them as JSON files under a folder (`FileStore`); Team and Enterprise keep them
 * in a database (`PostgresStore`). The hosts fold whichever they are given.
 *
 * Two views of one seam:
 *
 * - `Store` is what an implementation provides. A file answers at once and a database answers
 *   later, so every caller of a `Store` awaits (`Soon<T>` is `T | Promise<T>`).
 * - `LiveStore` is what a host needs: the same operations, synchronous, because a host folds
 *   its log in memory and answers a websocket message without waiting on the disk. The file
 *   store is a `LiveStore` directly; a database is mirrored into one by `MirrorStore`, which
 *   loads on start and writes through.
 */
import type { BranchMeta, ChainEvent, SerializedChain } from "@henosis/kernel";

/** The four logs. A `ledger` is a project's, `memory` and `chat` are an organisation's. */
export type LogKind = "session" | "ledger" | "memory" | "chat";
export const LOG_KINDS: readonly LogKind[] = ["session", "ledger", "memory", "chat"];

/** Any hash-chained log as it is persisted: a session log, a ledger, a memory or a chat. */
export type AnyLog = SerializedChain<ChainEvent>;

export type Soon<T> = T | Promise<T>;

/** A document with the number of times the store has written it (0 when the store keeps no count). */
export interface VersionedDoc {
  name: string;
  json: unknown;
  version: number;
}

/** One file version of a session: its content under the hash the kernel gave it. */
export interface StoredBlob {
  /** The session the content belongs to. */
  scope: string;
  hash: string;
  content: string;
}

/**
 * One write, as a store that takes several at once is given them (`Store.batch`). The same
 * operations as the methods of the same names.
 */
export type StoreOp =
  | { op: "writeLog"; kind: LogKind; id: string; log: AnyLog }
  | { op: "createLog"; kind: LogKind; id: string; log: AnyLog }
  | { op: "appendEvents"; kind: LogKind; id: string; events: ChainEvent[]; branches?: BranchMeta[] }
  | { op: "deleteLog"; kind: LogKind; id: string }
  | { op: "writeDoc"; name: string; json: unknown }
  | { op: "putBlob"; scope: string; hash: string; content: string };

/**
 * The largest file version a database keeps, in bytes of UTF-8. A row this size is read and
 * written whole; anything larger belongs in a file store or an object store, not in a row.
 */
export const MAX_BLOB_BYTES = 8 * 1024 * 1024;

export interface Store {
  /** The whole log, or null when the store has no log of that kind and id. */
  readLog(kind: LogKind, id: string): Soon<AnyLog | null>;
  /** Replace the log (create it when absent). */
  writeLog(kind: LogKind, id: string, log: AnyLog): Soon<void>;
  /**
   * Write a log only if the store holds none of that kind and id; a `StoreConflictError`
   * otherwise. A store without it has one writer, for whom `writeLog` does.
   */
  createLog?(kind: LogKind, id: string, log: AnyLog): Soon<void>;
  /**
   * Append events (each carries its branch and seq) to a log, creating it when absent. A
   * database appends rows; a file rewrites. `branches` is the log's full, ordered branch list
   * and is passed when a branch was created since the last append (the store upserts them).
   */
  appendEvents(kind: LogKind, id: string, events: ChainEvent[], branches?: BranchMeta[]): Soon<void>;
  /** Ids of every log of a kind, sorted. */
  listLogs(kind: LogKind): Soon<string[]>;
  /**
   * Remove a log and every event of it (retention, an admin's delete); nothing when absent. A
   * store without it is given an empty log in its place.
   */
  deleteLog?(kind: LogKind, id: string): Soon<void>;
  /** A document (orgs, users, push), or null when absent. */
  readDoc(name: string): Soon<unknown>;
  /** Write a document whole. A store that counts its writes answers the document's new version. */
  writeDoc(name: string, json: unknown): Soon<number | void>;
  /** Names of every document, sorted. */
  listDocs(): Soon<string[]>;
  /**
   * A store that counts each document's writes: every document's version without its content,
   * so a reader fetches only the documents that changed.
   */
  docVersions?(): Soon<Map<string, number>>;
  /**
   * A store that numbers its document writes in the order they were stored: the number of the
   * last write (`docsHead`), and the documents written since a number with the highest number
   * among them (`docsSince`). A reader that has both asks only for what changed.
   */
  docsHead?(): Soon<number>;
  docsSince?(seq: number): Soon<{ rows: { name: string; version: number }[]; head: number }>;
  /** A document with its version; null when absent. */
  readDocVersioned?(name: string): Soon<VersionedDoc | null>;
  /** Every document with its version, in one read. */
  readDocs?(): Soon<VersionedDoc[]>;
  /** Several logs of one kind in one read; a log the store does not hold is left out. */
  readLogs?(kind: LogKind, ids: string[]): Soon<Map<string, AnyLog>>;
  /**
   * Several writes as one: all of them are stored or none is, with one commit. Answers what
   * each write answered (a document's new version). A store without it is given them in turn.
   */
  batch?(ops: StoreOp[]): Promise<(number | undefined)[]>;
  /** Keep a file version of a session; one already kept under that hash is left as it is. */
  putBlob?(scope: string, hash: string, content: string): Soon<void>;
  /** File versions in (scope, hash) order, at most `limit`, after the one given. */
  readBlobs?(after: { scope: string; hash: string } | null, limit: number): Soon<StoredBlob[]>;
  /** Whether the store answers right now; throws what the driver threw when it does not. */
  ping?(): Promise<void>;
  /** Flush and release connections; the store is not used after. */
  close(): Soon<void>;
}

/** The synchronous view a host folds from and writes to; see the module comment. */
export interface LiveStore {
  readLog(kind: LogKind, id: string): AnyLog | null;
  writeLog(kind: LogKind, id: string, log: AnyLog): void;
  appendEvents(kind: LogKind, id: string, events: ChainEvent[], branches?: BranchMeta[]): void;
  listLogs(kind: LogKind): string[];
  /** Remove a log and every event of it; nothing when the store holds none of that kind and id. */
  deleteLog(kind: LogKind, id: string): void;
  readDoc(name: string): unknown;
  writeDoc(name: string, json: unknown): void;
  listDocs(): string[];
  /** Resolves once every write so far has reached the durable copy (at once for a file). */
  flush(): Promise<void>;
  /**
   * A store whose writes reach the durable copy later (a database behind a queue). A host that
   * holds events it has not handed over yet says so with `hold()` and calls what it returns
   * once it has; `durable()` then answers null when everything said so far is stored, or a
   * promise that resolves once it is. Nobody is told an event happened before that. Absent
   * on a store that writes as it is called (a folder).
   */
  hold?(): () => void;
  durable?(): Promise<void> | null;
  /** True while the durable copy is not answering and writes wait for it. */
  away?(): boolean;
  /**
   * File versions kept with the store instead of on this machine's disk: those of one session,
   * by hash, and one more. Absent on a store whose files are a folder beside the logs.
   */
  blobsOf?(scope: string): ReadonlyMap<string, string>;
  putBlob?(scope: string, hash: string, content: string): void;
  /**
   * A store another process may also write (a database behind several instances): read the
   * documents again and name those that changed. Absent on a store one process owns.
   */
  refreshDocs?(): Promise<string[]>;
  /**
   * The host that wrote this log has let go of it (a session at rest whose host was closed).
   * A store that keeps a copy of every log it writes drops that copy; the log is read from
   * the durable copy when it is next asked for. Absent on a store that keeps none.
   */
  releaseLog?(kind: LogKind, id: string): void;
  /**
   * Write a log that must not exist yet. Where the durable copy already holds a log of that
   * kind and id (another process made it), the durable copy is left as it is and the write is
   * reported as failed. Absent on a store one process owns, where `writeLog` is the same thing.
   */
  createLog?(kind: LogKind, id: string, log: AnyLog): void;
  /**
   * Ask the durable copy for a log this view has never seen and take it in when it is there;
   * true when it was. Absent on a store one process owns.
   */
  adoptLog?(kind: LogKind, id: string): Promise<boolean>;
  /**
   * Whether this process may serve the store right now: it holds the store's lease, renewed
   * here when it is close to its end. Absent on a store that has no lease (a folder, a test).
   */
  holds?(): Promise<boolean>;
  close(): Promise<void>;
}

/** A write the store refused because it would replace what another writer already stored. */
export class StoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreConflictError";
  }
}

/**
 * A write refused because the store's lease is another server's now (postgresStore.ts,
 * `fence`). The same end as any conflict: this process's memory is older than the database.
 */
export class StoreLostError extends StoreConflictError {
  constructor() {
    super("another server holds this store's lease; this one writes nothing more");
    this.name = "StoreLostError";
  }
}

/** The store is being served by another process: this one does not open it. */
export class StoreBusyError extends Error {
  constructor(
    readonly holder: string,
    readonly until: number,
  ) {
    super("Another server is serving this store. Try again in a moment.");
    this.name = "StoreBusyError";
  }
}

const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Log ids and doc names name files and rows; the same rule for every store. */
export function checkId(what: string, id: string): string {
  if (!ID.test(id)) throw new Error(`bad ${what} id ${id}`);
  return id;
}

/** A log's events in persisted order: branch by branch (creation order), seq ascending. */
export function eventsOf(log: AnyLog): ChainEvent[] {
  const out: ChainEvent[] = [];
  for (const b of log.branches) out.push(...(log.events[b.name] ?? []));
  return out;
}

/** An empty log, the shape `ChainLog.serialize()` gives before any event. */
export function emptyLog(): AnyLog {
  return { version: 1, branches: [], events: {} };
}

/** A copy that shares the event objects but none of the arrays, so callers may not alias the store. */
export function copyLog(log: AnyLog): AnyLog {
  const events: Record<string, ChainEvent[]> = {};
  for (const b of log.branches) events[b.name] = [...(log.events[b.name] ?? [])];
  return { version: 1, branches: log.branches.map((b) => ({ ...b })), events };
}

/** Apply an append to a log held in memory (the file store and the mirror both do this). */
export function applyAppend(log: AnyLog, events: ChainEvent[], branches?: BranchMeta[]): void {
  // A different event at a seq the log already holds is another writer's: the append is
  // refused whole, and what was stored first stays.
  for (const e of events) {
    const own = log.events[e.branch];
    const last = own?.[own.length - 1];
    if (!own || !last || e.seq > last.seq) continue;
    const held = own.find((x) => x.seq === e.seq);
    if (held && held.id !== e.id)
      throw new StoreConflictError(
        `another writer already stored event ${e.seq} of branch ${e.branch}`,
      );
  }
  if (branches) {
    log.branches = branches.map((b) => ({ ...b }));
    for (const b of branches) if (!log.events[b.name]) log.events[b.name] = [];
  }
  for (const e of events) {
    let own = log.events[e.branch];
    if (!own) {
      // An event on a branch the caller never announced: keep it rather than lose it.
      own = [];
      log.events[e.branch] = own;
      if (!log.branches.some((b) => b.name === e.branch))
        log.branches.push({ name: e.branch, parent: null, forkPoint: null, createdSeq: 0 });
    }
    const last = own[own.length - 1];
    if (last && e.seq <= last.seq) {
      // A re-sent event (a second flush of the same tail) replaces its seq in place.
      const at = own.findIndex((x) => x.seq === e.seq);
      if (at >= 0) own[at] = e;
      continue;
    }
    own.push(e);
  }
}
