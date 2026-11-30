/**
 * MirrorStore: a database as a `LiveStore`. `open()` loads every log and document into memory;
 * reads answer from the mirror and writes update it at once and reach the database in order
 * on a queue. `flush()` waits for the queue; `close()` flushes and closes the database.
 *
 * The hosts already hold every open log folded in memory, so the mirror costs little more
 * than the arrays that point at the same event objects. Nothing else writes the database
 * while a server owns it (one process per org in the Team edition), which is what makes a
 * load-on-start mirror sound.
 */
import type { BranchMeta, ChainEvent } from "@henosis/kernel";
import type { StoreLease } from "./lease.js";
import {
  type AnyLog,
  applyAppend,
  copyLog,
  emptyLog,
  type LiveStore,
  LOG_KINDS,
  type LogKind,
  type Store,
  StoreConflictError,
} from "./types.js";

export interface MirrorOptions {
  log?: ((line: string) => void) | undefined;
  /**
   * The lease this process holds on the database (lease.ts). With one, the mirror answers
   * `holds()` from it and gives it back on close; without, the mirror assumes it is alone.
   */
  lease?: StoreLease | undefined;
  /** Called when the database refused a write because another process wrote there first. */
  onConflict?: ((err: StoreConflictError) => void) | undefined;
}

export class MirrorStore implements LiveStore {
  private readonly logs = new Map<string, AnyLog>();
  private readonly docs = new Map<string, unknown>();
  /** How many times each document was written here, so a refresh never overwrites a newer local write. */
  private readonly docWrites = new Map<string, number>();
  private tail: Promise<void> = Promise.resolve();
  private failed: Error | null = null;
  private readonly log: (line: string) => void;
  private readonly lease: StoreLease | null;
  private readonly onConflict: ((err: StoreConflictError) => void) | null;

  private constructor(
    readonly inner: Store,
    opts: MirrorOptions,
  ) {
    this.log = opts.log ?? (() => {});
    this.lease = opts.lease ?? null;
    this.onConflict = opts.onConflict ?? null;
  }

  /** Load the whole store and return the mirror. */
  static async open(inner: Store, opts: MirrorOptions = {}): Promise<MirrorStore> {
    const m = new MirrorStore(inner, opts);
    for (const kind of LOG_KINDS)
      for (const id of await inner.listLogs(kind)) {
        const log = await inner.readLog(kind, id);
        if (log) m.logs.set(`${kind}/${id}`, log);
      }
    for (const name of await inner.listDocs()) m.docs.set(name, await inner.readDoc(name));
    return m;
  }

  readLog(kind: LogKind, id: string): AnyLog | null {
    const log = this.logs.get(`${kind}/${id}`);
    return log ? copyLog(log) : null;
  }

  writeLog(kind: LogKind, id: string, log: AnyLog): void {
    this.logs.set(`${kind}/${id}`, copyLog(log));
    const snapshot = copyLog(log);
    this.enqueue(() => this.inner.writeLog(kind, id, snapshot));
  }

  /**
   * A log this process is making for the first time. The database refuses it when it already
   * holds a log of that kind and id (another process made it), so theirs is never replaced.
   */
  createLog(kind: LogKind, id: string, log: AnyLog): void {
    this.logs.set(`${kind}/${id}`, copyLog(log));
    const snapshot = copyLog(log);
    this.enqueue(() =>
      this.inner.createLog
        ? this.inner.createLog(kind, id, snapshot)
        : this.inner.writeLog(kind, id, snapshot),
    );
  }

  /**
   * A log the mirror does not hold may still be in the database (another process made it after
   * this one loaded): read it there and take it in. True when the database had it.
   */
  async adoptLog(kind: LogKind, id: string): Promise<boolean> {
    const key = `${kind}/${id}`;
    if (this.logs.has(key)) return true;
    await this.tail;
    const log = await this.inner.readLog(kind, id);
    if (!log) return false;
    if (!this.logs.has(key)) this.logs.set(key, log);
    return true;
  }

  /** Whether this process still holds the store's lease; a store opened without one always does. */
  holds(): Promise<boolean> {
    return this.lease ? this.lease.holds() : Promise.resolve(true);
  }

  appendEvents(kind: LogKind, id: string, events: ChainEvent[], branches?: BranchMeta[]): void {
    const key = `${kind}/${id}`;
    let log = this.logs.get(key);
    if (!log) {
      log = emptyLog();
      this.logs.set(key, log);
    }
    applyAppend(log, events, branches);
    const evs = [...events];
    const brs = branches ? branches.map((b) => ({ ...b })) : undefined;
    this.enqueue(() => this.inner.appendEvents(kind, id, evs, brs));
  }

  listLogs(kind: LogKind): string[] {
    const prefix = `${kind}/`;
    return [...this.logs.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length))
      .sort();
  }

  deleteLog(kind: LogKind, id: string): void {
    this.logs.delete(`${kind}/${id}`);
    this.enqueue(() =>
      this.inner.deleteLog
        ? this.inner.deleteLog(kind, id)
        : this.inner.writeLog(kind, id, emptyLog()),
    );
  }

  readDoc(name: string): unknown {
    return this.docs.get(name) ?? null;
  }

  writeDoc(name: string, json: unknown): void {
    const snapshot: unknown = JSON.parse(JSON.stringify(json));
    this.docs.set(name, snapshot);
    this.docWrites.set(name, (this.docWrites.get(name) ?? 0) + 1);
    this.enqueue(() => this.inner.writeDoc(name, snapshot));
  }

  /**
   * Read the documents again from the database and return the names of those that changed.
   * The logs belong to the process that folds them and are not re-read; the documents (who is
   * in which workspace, the sealed keys, the invitations) are small and may have been written
   * by another instance of the server, which is what this is for. Pending writes are flushed
   * first, and a document written here while the refresh was reading keeps the local value.
   */
  async refreshDocs(): Promise<string[]> {
    await this.tail;
    const before = new Map(this.docWrites);
    const changed: string[] = [];
    for (const name of await this.inner.listDocs()) {
      const fresh = await this.inner.readDoc(name);
      if ((this.docWrites.get(name) ?? 0) !== (before.get(name) ?? 0)) continue;
      if (JSON.stringify(fresh) === JSON.stringify(this.docs.get(name) ?? null)) continue;
      this.docs.set(name, fresh);
      changed.push(name);
    }
    return changed;
  }

  listDocs(): string[] {
    return [...this.docs.keys()].sort();
  }

  /** Every write so far has reached the database, or the first one that did not is thrown. */
  async flush(): Promise<void> {
    await this.tail;
    if (this.failed) {
      const err = this.failed;
      this.failed = null;
      throw err;
    }
  }

  async close(): Promise<void> {
    try {
      await this.flush();
    } finally {
      // The lease goes last, after every write: the next process loads what this one wrote.
      await this.lease?.release().catch(() => {});
      await this.inner.close();
    }
  }

  private enqueue(fn: () => Promise<void> | void): void {
    this.tail = this.tail.then(fn).catch((err: unknown) => {
      const e = err instanceof Error ? err : new Error(String(err));
      // Another process wrote the same place first: theirs stays in the database, what this
      // one holds in memory is no longer what the database holds, and whoever runs it is
      // told (a server stops serving). It is not a failure of the database to report at close.
      if (e instanceof StoreConflictError) {
        this.log(`store: write refused: ${e.message}`);
        this.onConflict?.(e);
        return;
      }
      this.failed ??= e;
      this.log(`store: write failed: ${e.message}`);
    });
  }
}
