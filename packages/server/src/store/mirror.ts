/**
 * MirrorStore: a database as a `LiveStore`. `open()` loads every log, document and file
 * version into memory; reads answer from the mirror and writes update it at once and reach
 * the database in order on a queue. `flush()` waits for the queue; `close()` flushes and
 * closes the database.
 *
 * The hosts already hold every open log folded in memory, so the mirror costs little more
 * than the arrays that point at the same event objects. One process serves a database at a
 * time (lease.ts), which is what makes a load-on-start mirror sound.
 *
 * What the queue promises:
 *
 * - Order. Writes reach the database in the order they were made. Everything waiting when the
 *   database is next free goes as one batch with one commit (`Store.batch`), so a burst costs
 *   one round of the disk, not one per write, and a batch is stored whole or not at all.
 * - Nothing told before it is stored. `durable()` resolves once everything said so far is in
 *   the database, counting what a host still holds for its next flush (`hold()`); the server
 *   sends nothing to a client before that. A process that dies loses only what nobody was told.
 * - A database that goes away is waited for. A write that fails because the connection did
 *   (a restart, a failover, a stall) is tried again, a little later each time, for as long as
 *   it takes; `away()` says so meanwhile, and the server answers "try again" until it is back.
 *   A write the database refuses for itself is tried a few times and then reported: another
 *   writer's event in the way through `onConflict`, anything else through `onFailed`.
 * - No document write is lost to a refresh. Each document carries the version the database
 *   gave its last write. `refreshDocs()` asks for versions only, reads the documents whose
 *   version moved, and never replaces a document that has a write of this process waiting.
 *   Where the store numbers its document writes (Postgres), a look asks only about the
 *   documents written since the look before it, and about all of them every few minutes.
 */
import type { BranchMeta, ChainEvent } from "@henosis/kernel";
import type { StoreLease } from "./lease.js";
import { isConnectionError } from "./postgresStore.js";
import {
  type AnyLog,
  applyAppend,
  copyLog,
  emptyLog,
  type LiveStore,
  LOG_KINDS,
  type LogKind,
  MAX_BLOB_BYTES,
  type Store,
  StoreConflictError,
  type StoreOp,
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
  /**
   * Called when a write could not be stored though the database answered (it was tried a few
   * times). What this process holds in memory is then more than the database holds, so a
   * server stops, as it does on a conflict. Without it the failure is thrown by `flush()`.
   */
  onFailed?: ((err: Error) => void) | undefined;
  /** The pause before the first retry of a failed write, doubled each time up to five seconds. */
  retryMs?: number | undefined;
  /** The pause itself; tests inject one. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

interface Queued {
  seq: number;
  op: StoreOp;
}

/** Writes sent to the database as one batch at most. */
const MAX_BATCH = 200;
/** File versions read per round when the mirror loads. */
const BLOB_PAGE = 100;
/**
 * How often a look asks for every document's version, where the looks in between ask only for
 * the documents written since the last one (`refreshDocs`).
 */
export const ALL_VERSIONS_EVERY_MS = 5 * 60_000;
/** How often a write the database answered with an error is sent before it is reported. */
const TRIES = 3;
const MAX_RETRY_MS = 5000;
/** The longest a host's unflushed events are waited for (a flush comes 20 ms after an event). */
const HOLD_MAX_MS = 5000;
const NO_BLOBS: ReadonlyMap<string, string> = new Map();

type Outcome = { ok: true; value: unknown } | { ok: false; error: Error };

export class MirrorStore implements LiveStore {
  private readonly logs = new Map<string, AnyLog>();
  private readonly docs = new Map<string, unknown>();
  /** The version the database gave each document when this process last read or wrote it. */
  private readonly docVersion = new Map<string, number>();
  /**
   * Where the inner store's count of document writes stood when it was last looked at
   * (`docsSince`); null until it is known, and on a store that does not count.
   */
  private docSeq: number | null = null;
  /** When every document's version was last asked for, on this process's clock. */
  private allLookedAt = 0;
  /** How many times each document was written here (for a store that keeps no versions). */
  private readonly docWrites = new Map<string, number>();
  /** Writes of each document that are not in the database yet. */
  private readonly docPending = new Map<string, number>();
  private readonly blobs = new Map<string, Map<string, string>>();
  private readonly queue: Queued[] = [];
  /** The number of the last write made, and of the last one stored (or given up on). */
  private enqueued = 0;
  private settled = 0;
  private readonly waiters: { upTo: number; resolve: () => void }[] = [];
  private readonly held = new Set<Promise<void>>();
  private pumping = false;
  private probing = false;
  private closing = false;
  private isAway = false;
  private failed: Error | null = null;
  private readonly log: (line: string) => void;
  private readonly lease: StoreLease | null;
  private readonly onConflict: ((err: StoreConflictError) => void) | null;
  private readonly onFailed: ((err: Error) => void) | null;
  private readonly retryMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  /**
   * File versions kept in the database: those of one session by hash, and one more. Present
   * only over a store that keeps them; over any other the hosts keep files on disk as before.
   */
  blobsOf?: (scope: string) => ReadonlyMap<string, string>;
  putBlob?: (scope: string, hash: string, content: string) => void;

  private constructor(
    readonly inner: Store,
    opts: MirrorOptions,
  ) {
    this.log = opts.log ?? (() => {});
    this.lease = opts.lease ?? null;
    this.onConflict = opts.onConflict ?? null;
    this.onFailed = opts.onFailed ?? null;
    this.retryMs = opts.retryMs ?? 100;
    this.sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    if (inner.putBlob && inner.readBlobs) {
      this.blobsOf = (scope) => this.blobs.get(scope) ?? NO_BLOBS;
      this.putBlob = (scope, hash, content) => this.keepBlob(scope, hash, content);
    }
  }

  /** Load the whole store and return the mirror. */
  static async open(inner: Store, opts: MirrorOptions = {}): Promise<MirrorStore> {
    const m = new MirrorStore(inner, opts);
    for (const kind of LOG_KINDS) {
      const ids = await inner.listLogs(kind);
      if (inner.readLogs) {
        for (const [id, log] of await inner.readLogs(kind, ids)) m.logs.set(`${kind}/${id}`, log);
        continue;
      }
      for (const id of ids) {
        const log = await inner.readLog(kind, id);
        if (log) m.logs.set(`${kind}/${id}`, log);
      }
    }
    if (inner.readDocs) {
      // The count is read before the documents: a write that lands between the two reads is
      // asked for again at the first look, never missed.
      if (inner.docsHead && inner.docsSince) {
        m.docSeq = await inner.docsHead();
        m.allLookedAt = Date.now();
      }
      for (const d of await inner.readDocs()) {
        m.docs.set(d.name, d.json);
        m.docVersion.set(d.name, d.version);
      }
    } else {
      for (const name of await inner.listDocs()) m.docs.set(name, await inner.readDoc(name));
    }
    if (inner.readBlobs && inner.putBlob) {
      let after: { scope: string; hash: string } | null = null;
      for (;;) {
        const page = await inner.readBlobs(after, BLOB_PAGE);
        for (const b of page) m.blobMap(b.scope).set(b.hash, b.content);
        const last = page[page.length - 1];
        if (!last || page.length < BLOB_PAGE) break;
        after = { scope: last.scope, hash: last.hash };
      }
    }
    return m;
  }

  readLog(kind: LogKind, id: string): AnyLog | null {
    const log = this.logs.get(`${kind}/${id}`);
    return log ? copyLog(log) : null;
  }

  writeLog(kind: LogKind, id: string, log: AnyLog): void {
    this.logs.set(`${kind}/${id}`, copyLog(log));
    this.enqueue({ op: "writeLog", kind, id, log: copyLog(log) });
  }

  /**
   * A log this process is making for the first time. The database refuses it when it already
   * holds a log of that kind and id (another process made it), so theirs is never replaced.
   */
  createLog(kind: LogKind, id: string, log: AnyLog): void {
    this.logs.set(`${kind}/${id}`, copyLog(log));
    this.enqueue({ op: "createLog", kind, id, log: copyLog(log) });
  }

  /**
   * A log the mirror does not hold may still be in the database (another process made it after
   * this one loaded): read it there and take it in. True when the database had it.
   */
  async adoptLog(kind: LogKind, id: string): Promise<boolean> {
    const key = `${kind}/${id}`;
    if (this.logs.has(key)) return true;
    // What this process has said about the log (a delete, say) is in the database first.
    await this.reached(this.enqueued);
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
    const brs = branches ? branches.map((b) => ({ ...b })) : undefined;
    this.enqueue({
      op: "appendEvents",
      kind,
      id,
      events: [...events],
      ...(brs ? { branches: brs } : {}),
    });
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
    // A session's file versions go with its log, here and in the database.
    if (kind === "session") this.blobs.delete(id);
    this.enqueue({ op: "deleteLog", kind, id });
  }

  readDoc(name: string): unknown {
    return this.docs.get(name) ?? null;
  }

  writeDoc(name: string, json: unknown): void {
    const snapshot: unknown = JSON.parse(JSON.stringify(json));
    this.docs.set(name, snapshot);
    this.docWrites.set(name, (this.docWrites.get(name) ?? 0) + 1);
    this.docPending.set(name, (this.docPending.get(name) ?? 0) + 1);
    this.enqueue({ op: "writeDoc", name, json: snapshot });
  }

  /**
   * Read again the documents another process changed and return their names. The logs belong
   * to the process that folds them and are not re-read; the documents (who is in which
   * workspace, the sealed keys, the invitations) may have been written by another instance of
   * the server or by a command beside it.
   *
   * Only versions are asked for; a document is read when its version is past the one this
   * process knows. A document with a write of this process still on its way keeps the local
   * value, whatever the database holds: that write is newer than anything read here, and it
   * was already answered for. This is what loses no write when many arrive at once.
   */
  async refreshDocs(): Promise<string[]> {
    if (this.isAway) return [];
    const changed: string[] = [];
    const inner = this.inner;
    try {
      if (inner.docVersions && inner.readDocVersioned) {
        // Where the store numbers its document writes, only the documents written since the
        // last look are asked about. Every version is still asked for once in a while: a
        // server built before the numbers writes documents without one.
        let versions: Iterable<[string, number]>;
        const counted = inner.docsHead && inner.docsSince;
        const now = Date.now();
        if (counted && this.docSeq !== null && now - this.allLookedAt < ALL_VERSIONS_EVERY_MS) {
          const since = await inner.docsSince?.(this.docSeq);
          versions = (since?.rows ?? []).map((r): [string, number] => [r.name, r.version]);
          this.docSeq = Math.max(this.docSeq, since?.head ?? this.docSeq);
        } else {
          const head = counted ? await inner.docsHead?.() : undefined;
          versions = await inner.docVersions();
          if (head !== undefined) this.docSeq = head;
          this.allLookedAt = now;
        }
        for (const [name, version] of versions) {
          if (this.docPending.get(name)) continue;
          if (this.docs.has(name) && version <= (this.docVersion.get(name) ?? -1)) continue;
          const row = await inner.readDocVersioned(name);
          // A write made here while the database was read wins; so does one stored meanwhile.
          if (!row || this.docPending.get(name)) continue;
          if (this.docs.has(name) && row.version <= (this.docVersion.get(name) ?? -1)) continue;
          this.docVersion.set(name, row.version);
          if (same(row.json, this.docs.get(name) ?? null)) continue;
          this.docs.set(name, row.json);
          changed.push(name);
        }
        return changed;
      }
      // A store without versions: every document is read, and one is taken only when nothing
      // was written to it here since before the read began.
      for (const name of await inner.listDocs()) {
        if (this.docPending.get(name)) continue;
        const wrote = this.docWrites.get(name) ?? 0;
        const fresh = await inner.readDoc(name);
        if (this.docPending.get(name) || (this.docWrites.get(name) ?? 0) !== wrote) continue;
        if (same(fresh, this.docs.get(name) ?? null)) continue;
        this.docs.set(name, fresh);
        changed.push(name);
      }
      return changed;
    } catch (err) {
      this.trouble(err);
      throw err;
    }
  }

  listDocs(): string[] {
    return [...this.docs.keys()].sort();
  }

  // ---- what is stored, and what is still on its way ----------------------------------

  /**
   * A host holds events it has not handed to the store yet (it writes a little later, so a
   * burst is one write): `durable()` waits for them too. Call what this returns once they are
   * handed over.
   */
  hold(): () => void {
    let release: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.held.add(waiting);
    const done = () => {
      clearTimeout(late);
      if (!this.held.delete(waiting)) return;
      release();
    };
    // A host flushes within milliseconds. One that never does (a bug, not a slow database)
    // must not keep every client waiting for ever: it is let go, and the log says so.
    const late = setTimeout(() => {
      if (!this.held.has(waiting)) return;
      this.log(`store: events were held for ${HOLD_MAX_MS / 1000} s without a flush; no longer waited for`);
      done();
    }, HOLD_MAX_MS);
    late.unref();
    return done;
  }

  /**
   * Null when everything said so far is in the database; otherwise a promise that resolves
   * once it is. While the database is away it does not resolve.
   */
  durable(): Promise<void> | null {
    if (!this.held.size && this.settled === this.enqueued) return null;
    return Promise.all([...this.held]).then(() => this.reached(this.enqueued));
  }

  /** True while the database is not answering and writes wait for it. */
  away(): boolean {
    return this.isAway;
  }

  /**
   * Something outside the queue could not reach the database (a pooled connection broke, the
   * lease was not renewed, a refresh failed): the mirror says "away" and asks the database
   * until it answers again, so a server with nothing to write finds out and recovers too.
   */
  trouble(err: unknown): void {
    if (this.closing || !isConnectionError(err) || !this.inner.ping) return;
    this.setAway(err);
    if (this.probing) return;
    this.probing = true;
    void (async () => {
      let wait = this.retryMs;
      while (this.isAway && !this.closing) {
        await this.sleep(wait);
        wait = Math.min(wait * 2, MAX_RETRY_MS);
        try {
          await this.inner.ping?.();
          // The queue says "back" itself when it has writes waiting: they are the proof.
          if (!this.queue.length) this.setBack();
        } catch {
          // Still away.
        }
      }
      this.probing = false;
    })();
  }

  /** Every write so far has reached the database, or the first one that did not is thrown. */
  async flush(): Promise<void> {
    await this.reached(this.enqueued);
    if (this.failed) {
      const err = this.failed;
      this.failed = null;
      throw err;
    }
  }

  async close(): Promise<void> {
    // From here a write that cannot reach the database is given up on instead of waited for.
    this.closing = true;
    try {
      await this.flush();
    } finally {
      // The lease goes last, after every write: the next process loads what this one wrote.
      await this.lease?.release().catch(() => {});
      await this.inner.close();
    }
  }

  // ---- internals ---------------------------------------------------------------------

  private blobMap(scope: string): Map<string, string> {
    let own = this.blobs.get(scope);
    if (!own) {
      own = new Map();
      this.blobs.set(scope, own);
    }
    return own;
  }

  private keepBlob(scope: string, hash: string, content: string): void {
    const own = this.blobMap(scope);
    if (own.has(hash)) return;
    if (Buffer.byteLength(content, "utf8") > MAX_BLOB_BYTES)
      throw new Error(
        `This file is too large to keep: one version holds at most ${MAX_BLOB_BYTES / (1024 * 1024)} MB.`,
      );
    own.set(hash, content);
    this.enqueue({ op: "putBlob", scope, hash, content });
  }

  private reached(upTo: number): Promise<void> {
    if (this.settled >= upTo) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ upTo, resolve }));
  }

  private enqueue(op: StoreOp): void {
    this.enqueued += 1;
    this.queue.push({ seq: this.enqueued, op });
    if (this.pumping) return;
    this.pumping = true;
    // On a microtask: every write made in this turn of the loop goes in the same batch.
    queueMicrotask(() => void this.pump());
  }

  private async pump(): Promise<void> {
    while (this.queue.length) {
      const batch = this.queue.slice(0, MAX_BATCH);
      try {
        await this.store(batch);
      } catch (err) {
        // Nothing in `store` throws; if something did, the queue still moves and says so.
        this.refused(err instanceof Error ? err : new Error(String(err)));
      }
      this.queue.splice(0, batch.length);
      for (const q of batch) {
        if (q.op.op !== "writeDoc") continue;
        const left = (this.docPending.get(q.op.name) ?? 1) - 1;
        if (left > 0) this.docPending.set(q.op.name, left);
        else this.docPending.delete(q.op.name);
      }
      this.settled = (batch[batch.length - 1] as Queued).seq;
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const w = this.waiters[i] as { upTo: number; resolve: () => void };
        if (w.upTo > this.settled) continue;
        this.waiters.splice(i, 1);
        w.resolve();
      }
    }
    this.pumping = false;
  }

  /** Store one batch: as one commit where the database takes it, else (or failing that) in turn. */
  private async store(batch: Queued[]): Promise<void> {
    // Of several writes of one document in a batch the database needs the last: the batch is
    // stored whole, so nobody can see the ones before it.
    const lastDoc = new Map<string, number>();
    batch.forEach((q, i) => {
      if (q.op.op === "writeDoc") lastDoc.set(q.op.name, i);
    });
    const ops = batch
      .filter((q, i) => q.op.op !== "writeDoc" || lastDoc.get(q.op.name) === i)
      .map((q) => q.op);
    const together = this.inner.batch?.bind(this.inner);
    if (together && ops.length > 1) {
      const all = await this.attempt(() => together(ops));
      if (all.ok) {
        const versions = all.value as (number | undefined)[];
        ops.forEach((op, i) => {
          this.stored(op, versions[i]);
        });
        return;
      }
      // Refused or failed as a whole and rolled back: one by one, to find which write it is.
    }
    for (const op of ops) {
      const one = await this.attempt(() => this.apply(op));
      if (one.ok) this.stored(op, one.value);
      else this.refused(one.error);
    }
  }

  private apply(o: StoreOp): unknown {
    const inner = this.inner;
    switch (o.op) {
      case "writeLog":
        return inner.writeLog(o.kind, o.id, o.log);
      case "createLog":
        return inner.createLog
          ? inner.createLog(o.kind, o.id, o.log)
          : inner.writeLog(o.kind, o.id, o.log);
      case "appendEvents":
        return inner.appendEvents(o.kind, o.id, o.events, o.branches);
      case "deleteLog":
        return inner.deleteLog
          ? inner.deleteLog(o.kind, o.id)
          : inner.writeLog(o.kind, o.id, emptyLog());
      case "writeDoc":
        return inner.writeDoc(o.name, o.json);
      case "putBlob":
        return inner.putBlob?.(o.scope, o.hash, o.content);
    }
  }

  /**
   * Run one write until the database has it. A connection that failed is waited for, for as
   * long as it takes (not while closing). An error the database answered with is final when
   * it is a conflict, and otherwise after a few tries.
   */
  private async attempt(run: () => unknown): Promise<Outcome> {
    let wait = this.retryMs;
    let tries = 0;
    for (;;) {
      try {
        const value = await run();
        this.setBack();
        return { ok: true, value };
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (error instanceof StoreConflictError) return { ok: false, error };
        if (isConnectionError(error)) {
          if (this.closing) return { ok: false, error };
          this.setAway(error);
        } else {
          tries += 1;
          if (tries >= TRIES) return { ok: false, error };
        }
        await this.sleep(wait);
        wait = Math.min(wait * 2, MAX_RETRY_MS);
      }
    }
  }

  private stored(op: StoreOp, value: unknown): void {
    if (op.op !== "writeDoc" || typeof value !== "number") return;
    const known = this.docVersion.get(op.name);
    // One more than the version this process knew, or another process wrote in between.
    if (known !== undefined && value > known + 1)
      this.log(
        `store: document ${op.name} was also written by another process; this server's copy replaced it`,
      );
    this.docVersion.set(op.name, Math.max(value, known ?? 0));
  }

  private refused(e: Error): void {
    // Another process wrote the same place first: theirs stays in the database, what this
    // one holds in memory is no longer what the database holds, and whoever runs it is
    // told (a server stops serving). It is not a failure of the database to report at close.
    if (e instanceof StoreConflictError) {
      this.log(`store: write refused: ${e.message}`);
      if (!this.closing) this.onConflict?.(e);
      return;
    }
    this.failed ??= e;
    this.log(`store: write failed: ${e.message}`);
    if (!this.closing) this.onFailed?.(e);
  }

  private setAway(err: unknown): void {
    if (this.isAway) return;
    this.isAway = true;
    this.log(
      `store: the database is not answering (${err instanceof Error ? err.message : String(err)}); writes wait and are tried again`,
    );
  }

  private setBack(): void {
    if (!this.isAway) return;
    this.isAway = false;
    this.log("store: the database is answering again");
  }
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
