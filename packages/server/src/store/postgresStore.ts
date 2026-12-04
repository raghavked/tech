/**
 * PostgresStore: the Team and Enterprise editions' store. The same logs as the folder, one
 * row per event, with the hash chain intact so `henosis migrate` can prove a copy faithful.
 *
 *   branches (kind, log_id, name, parent, fork_point, created_seq, ord)   one row per branch
 *   events   (kind, log_id, branch, seq, event jsonb)                     one row per event
 *   docs     (name, json jsonb, version)                                  orgs, users, push
 *   blobs    (scope, hash, content)                                       file versions by session
 *   leases   (name, holder, expires_at)                                   which process serves it
 *
 * A log exists when it has a branch row. `appendEvents` inserts rows and never replaces a
 * different event at a seq the log already holds; `createLog` writes a log only where none
 * exists; `writeLog` replaces the log in one transaction. A document carries a version that
 * goes up by one with each write, so a reader can tell which documents changed without
 * reading them. `batch` stores several writes with one commit. The connection comes from
 * `HENOSIS_DATABASE_URL` (`connect()`), or any pool with the `pg` shape, which is how the
 * tests run it on pg-mem without a server.
 */
import type { BranchMeta, ChainEvent } from "@henosis/kernel";
import {
  type AnyLog,
  checkId,
  type LogKind,
  MAX_BLOB_BYTES,
  type Store,
  StoreConflictError,
  type StoredBlob,
  StoreLostError,
  type StoreOp,
  type VersionedDoc,
} from "./types.js";

export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The part of a `pg.Pool` the store uses; pg-mem's adapter provides the same. */
export interface PgPool extends PgQueryable {
  connect(): Promise<PgQueryable & { release(): void }>;
  end(): Promise<void>;
  /** `pg` tells the pool of a connection that broke while idle; unheard, that ends the process. */
  on?(event: "error", listener: (err: Error) => void): unknown;
}

const SCHEMA = [
  `create table if not exists branches (
    kind text not null,
    log_id text not null,
    name text not null,
    parent text,
    fork_point text,
    created_seq integer not null,
    ord integer not null,
    primary key (kind, log_id, name)
  )`,
  `create table if not exists events (
    kind text not null,
    log_id text not null,
    branch text not null,
    seq integer not null,
    event jsonb not null,
    primary key (kind, log_id, branch, seq)
  )`,
  `create table if not exists docs (
    name text primary key,
    json jsonb not null
  )`,
  // A database made before documents were counted gets the column; its documents start at 0.
  `alter table docs add column if not exists version bigint not null default 0`,
  // Every write of a document takes the next number of one counter, in the write's own
  // transaction, so a reader can ask for the documents written since the number it last saw
  // (`docsSince`). A database made before the counter has its documents at 0.
  `alter table docs add column if not exists seq bigint not null default 0`,
  `create table if not exists docs_head (
    id integer primary key,
    seq bigint not null
  )`,
  `insert into docs_head (id, seq) values (1, 0) on conflict (id) do nothing`,
  `create index if not exists docs_by_seq on docs (seq)`,
  `create table if not exists blobs (
    scope text not null,
    hash text not null,
    content text not null,
    primary key (scope, hash)
  )`,
  `create table if not exists leases (
    name text primary key,
    holder text not null,
    expires_at bigint not null
  )`,
];

/** Who holds a lease after an attempt to take it, and until when (ms since the epoch). */
export interface LeaseState {
  held: boolean;
  holder: string;
  until: number;
}

const UPSERT_BRANCH = `insert into branches (kind, log_id, name, parent, fork_point, created_seq, ord)
  values ($1, $2, $3, $4, $5, $6, $7)
  on conflict (kind, log_id, name) do update
  set parent = excluded.parent, fork_point = excluded.fork_point,
      created_seq = excluded.created_seq, ord = excluded.ord`;

/** Rows per insert statement; well under the driver's parameter limit. */
const CHUNK = 200;

/** How many logs one read asks for (`readLogs`). */
const LOGS_PER_READ = 100;

export class PostgresStore implements Store {
  /**
   * Told when a pooled connection broke while nobody was using it (the database restarted, a
   * proxy closed it). The pool drops the connection and opens another when it is next asked.
   */
  onPoolError: ((err: Error) => void) | null = null;

  /**
   * The lease this process writes under (lease.ts). With one, every write looks at the lease
   * row inside its own transaction and is refused when the row names another holder: a server
   * that was frozen while another took the store writes nothing when it wakes, whatever it
   * still had queued. The look locks the row for the length of the write, so a taker either
   * waits for the write and then reads it, or took the store first and the write is refused.
   *
   * `idleMs`: the database ends a write of this process that has sat idle in its transaction
   * for that long. A server frozen in the middle of a write would otherwise keep the lease
   * row locked for as long as it is frozen, and the server that takes over would wait for it.
   * With the lease's length here, that lock is gone by the time the lease is.
   */
  fence: { name: string; holder: string; idleMs?: number | undefined } | null = null;

  constructor(private readonly pool: PgPool) {
    // Without a listener `pg` throws this from the event loop and the process ends.
    pool.on?.("error", (err) => this.onPoolError?.(err));
  }

  /** A store on the database `HENOSIS_DATABASE_URL` (or `url`) names; the schema is not created here. */
  static async connect(url = process.env.HENOSIS_DATABASE_URL): Promise<PostgresStore> {
    if (!url) throw new Error("HENOSIS_DATABASE_URL is unset; pass --database-url or set it");
    const mod = (await import("pg")) as unknown as {
      default?: { Pool: new (opts: { connectionString: string }) => PgPool };
      Pool?: new (opts: { connectionString: string }) => PgPool;
    };
    const Pool = mod.default?.Pool ?? mod.Pool;
    if (!Pool) throw new Error("the pg driver did not export Pool");
    return new PostgresStore(new Pool({ connectionString: url }));
  }

  /** Create the tables (and the columns added since) when they are missing; safe to run on every start. */
  async ensureSchema(): Promise<void> {
    for (const ddl of SCHEMA) await this.pool.query(ddl);
  }

  async readLog(kind: LogKind, id: string): Promise<AnyLog | null> {
    checkId(kind, id);
    const branches = await this.pool.query(
      `select name, parent, fork_point, created_seq from branches
       where kind = $1 and log_id = $2 order by ord, name`,
      [kind, id],
    );
    if (!branches.rows.length) return null;
    const rows = await this.pool.query(
      `select branch, event from events where kind = $1 and log_id = $2 order by branch, seq`,
      [kind, id],
    );
    const events: Record<string, ChainEvent[]> = {};
    const metas: BranchMeta[] = branches.rows.map((r) => {
      events[r.name as string] = [];
      return {
        name: r.name as string,
        parent: (r.parent as string | null) ?? null,
        forkPoint: (r.fork_point as string | null) ?? null,
        createdSeq: Number(r.created_seq),
      };
    });
    for (const r of rows.rows) {
      const branch = r.branch as string;
      (events[branch] ??= []).push(orderedEvent(r.event));
    }
    return { version: 1, branches: metas, events };
  }

  /**
   * Several logs of one kind in two reads per hundred, not two per log: what a start that
   * loads the whole store spends on round trips is then a hundredth of what it was.
   */
  async readLogs(kind: LogKind, ids: string[]): Promise<Map<string, AnyLog>> {
    const out = new Map<string, AnyLog>();
    for (let at = 0; at < ids.length; at += LOGS_PER_READ) {
      const chunk = ids.slice(at, at + LOGS_PER_READ).map((id) => checkId(kind, id));
      const marks = chunk.map((_, i) => `$${i + 2}`).join(", ");
      const branches = await this.pool.query(
        `select log_id, name, parent, fork_point, created_seq from branches
         where kind = $1 and log_id in (${marks}) order by log_id, ord, name`,
        [kind, ...chunk],
      );
      for (const r of branches.rows) {
        const id = r.log_id as string;
        let log = out.get(id);
        if (!log) {
          log = { version: 1, branches: [], events: {} };
          out.set(id, log);
        }
        log.events[r.name as string] = [];
        log.branches.push({
          name: r.name as string,
          parent: (r.parent as string | null) ?? null,
          forkPoint: (r.fork_point as string | null) ?? null,
          createdSeq: Number(r.created_seq),
        });
      }
      const rows = await this.pool.query(
        `select log_id, branch, event from events
         where kind = $1 and log_id in (${marks}) order by log_id, branch, seq`,
        [kind, ...chunk],
      );
      for (const r of rows.rows) {
        const log = out.get(r.log_id as string);
        if (!log) continue;
        const branch = r.branch as string;
        let own = log.events[branch];
        if (!own) {
          own = [];
          log.events[branch] = own;
        }
        own.push(orderedEvent(r.event));
      }
    }
    return out;
  }

  async writeLog(kind: LogKind, id: string, log: AnyLog): Promise<void> {
    checkId(kind, id);
    await this.transaction((c) => this.writeLogIn(c, kind, id, log));
  }

  private async writeLogIn(c: PgQueryable, kind: LogKind, id: string, log: AnyLog): Promise<void> {
    await c.query("delete from events where kind = $1 and log_id = $2", [kind, id]);
    await c.query("delete from branches where kind = $1 and log_id = $2", [kind, id]);
    await this.putBranches(c, kind, id, log.branches);
    const all: ChainEvent[] = [];
    for (const b of log.branches) all.push(...(log.events[b.name] ?? []));
    await this.putEvents(c, kind, id, all);
  }

  async appendEvents(
    kind: LogKind,
    id: string,
    events: ChainEvent[],
    branches?: BranchMeta[],
  ): Promise<void> {
    checkId(kind, id);
    if (!events.length && !branches) return;
    await this.transaction((c) => this.appendEventsIn(c, kind, id, events, branches));
  }

  private async appendEventsIn(
    c: PgQueryable,
    kind: LogKind,
    id: string,
    events: ChainEvent[],
    branches?: BranchMeta[],
  ): Promise<void> {
    if (!events.length && !branches) return;
    if (branches) await this.putBranches(c, kind, id, branches);
    // A branch named by an event but announced by nobody (the first append of a new log,
    // or a caller that skipped `branches`) still gets its row, so the log stays listable.
    const have = await c.query("select name from branches where kind = $1 and log_id = $2", [
      kind,
      id,
    ]);
    const known = new Set(have.rows.map((r) => r.name as string));
    const missing = [...new Set(events.map((e) => e.branch))].filter((n) => !known.has(n));
    if (missing.length)
      await this.putBranches(
        c,
        kind,
        id,
        missing.map((name) => ({ name, parent: null, forkPoint: null, createdSeq: 0 })),
        known.size,
      );
    await this.putEvents(c, kind, id, events, true);
    await this.refuseOverwrite(c, kind, id, events);
  }

  /**
   * Write a log the database must not hold yet; one that is already there is left as it is.
   * The same log sent a second time is not a conflict: a write whose answer was lost when the
   * connection broke is sent again, and finds its own first event already stored.
   */
  async createLog(kind: LogKind, id: string, log: AnyLog): Promise<void> {
    checkId(kind, id);
    await this.transaction((c) => this.createLogIn(c, kind, id, log));
  }

  private async createLogIn(c: PgQueryable, kind: LogKind, id: string, log: AnyLog): Promise<void> {
    const all: ChainEvent[] = [];
    for (const b of log.branches) all.push(...(log.events[b.name] ?? []));
    const have = await c.query(
      "select name from branches where kind = $1 and log_id = $2 limit 1",
      [kind, id],
    );
    if (have.rows.length) {
      const first = all[0];
      const held = first
        ? await c.query(
            "select event from events where kind = $1 and log_id = $2 and branch = $3 and seq = $4",
            [kind, id, first.branch, first.seq],
          )
        : { rows: [] };
      if (!first || (held.rows[0]?.event as ChainEvent | undefined)?.id !== first.id)
        throw new StoreConflictError(`the store already holds a ${kind} log called ${id}`);
    }
    await this.putBranches(c, kind, id, log.branches);
    await this.putEvents(c, kind, id, all, true);
    await this.refuseOverwrite(c, kind, id, all);
  }

  /**
   * Several writes with one commit: all are stored or none is. A refused write (another
   * writer's event in the way) refuses the whole batch, and the caller sends them one by one
   * to find which.
   */
  async batch(ops: StoreOp[]): Promise<(number | undefined)[]> {
    const out: (number | undefined)[] = [];
    if (!ops.length) return out;
    for (const o of ops)
      checkId(o.op === "writeDoc" ? "doc" : o.op === "putBlob" ? "session" : o.kind, idOf(o));
    await this.transaction(async (c) => {
      out.length = 0;
      for (const o of ops) out.push(await this.applyIn(c, o));
    });
    return out;
  }

  private async applyIn(c: PgQueryable, o: StoreOp): Promise<number | undefined> {
    switch (o.op) {
      case "writeLog":
        await this.writeLogIn(c, o.kind, o.id, o.log);
        return undefined;
      case "createLog":
        await this.createLogIn(c, o.kind, o.id, o.log);
        return undefined;
      case "appendEvents":
        await this.appendEventsIn(c, o.kind, o.id, o.events, o.branches);
        return undefined;
      case "deleteLog":
        await this.deleteLogIn(c, o.kind, o.id);
        return undefined;
      case "writeDoc":
        return this.writeDocIn(c, o.name, o.json);
      case "putBlob":
        await this.putBlobIn(c, o.scope, o.hash, o.content);
        return undefined;
    }
  }

  // ---- the lease: one process serves a database at a time (lease.ts) ---------------------

  /**
   * Take the lease when nobody holds it or the holder let it run out. Answers who holds it
   * after the attempt and until when; `held` says whether that is `holder`.
   */
  async tryLease(name: string, holder: string, ttlMs: number, now = Date.now()): Promise<LeaseState> {
    const until = now + ttlMs;
    // Nobody ever held it: the row is made here. Somebody did and let it run out (or gave it
    // back): the row changes hands in one statement, so two takers cannot both have it.
    await this.pool.query(
      `insert into leases (name, holder, expires_at) values ($1, $2, $3)
       on conflict (name) do nothing`,
      [name, holder, until],
    );
    await this.pool.query(
      "update leases set holder = $2, expires_at = $3 where name = $1 and expires_at < $4",
      [name, holder, until, now],
    );
    const r = await this.pool.query("select holder, expires_at from leases where name = $1", [
      name,
    ]);
    const row = r.rows[0];
    const current = String(row?.holder ?? "");
    return { held: current === holder, holder: current, until: Number(row?.expires_at ?? 0) };
  }

  /**
   * Keep the lease: true while it is still this holder's (in date or not: nobody took it).
   * False once another process took it, however long ago, and whatever it did with it since.
   */
  async renewLease(name: string, holder: string, ttlMs: number, now = Date.now()): Promise<boolean> {
    const r = await this.pool.query(
      "update leases set expires_at = $3 where name = $1 and holder = $2 returning name",
      [name, holder, now + ttlMs],
    );
    return r.rows.length > 0;
  }

  /** Give the lease back, so the next process need not wait for it to run out. */
  async releaseLease(name: string, holder: string): Promise<void> {
    await this.pool.query("update leases set expires_at = 0 where name = $1 and holder = $2", [
      name,
      holder,
    ]);
  }

  /** The database's own time in milliseconds: what a lease's end is compared with (lease.ts). */
  async clock(): Promise<number> {
    const r = await this.pool.query(
      "select (extract(epoch from clock_timestamp()) * 1000)::float8 as now",
    );
    return Number(r.rows[0]?.now);
  }

  /** Leave a note beside a lease (lease.ts, "hand over"): `who` wants it, until the note runs out. */
  async askLease(name: string, who: string, ttlMs: number, now = Date.now()): Promise<void> {
    await this.pool.query(
      `insert into leases (name, holder, expires_at) values ($1, $2, $3)
       on conflict (name) do update set holder = excluded.holder, expires_at = excluded.expires_at`,
      [name, who, now + ttlMs],
    );
  }

  /** Who left a note that has not run out; null when nobody did. */
  async askedLease(name: string, now = Date.now()): Promise<string | null> {
    const r = await this.pool.query(
      "select holder from leases where name = $1 and expires_at >= $2",
      [name, now],
    );
    return r.rows.length ? String(r.rows[0]?.holder ?? "") || null : null;
  }

  async listLogs(kind: LogKind): Promise<string[]> {
    const r = await this.pool.query(
      "select distinct log_id from branches where kind = $1 order by log_id",
      [kind],
    );
    return r.rows.map((x) => x.log_id as string);
  }

  async deleteLog(kind: LogKind, id: string): Promise<void> {
    checkId(kind, id);
    await this.transaction((c) => this.deleteLogIn(c, kind, id));
  }

  private async deleteLogIn(c: PgQueryable, kind: LogKind, id: string): Promise<void> {
    await c.query("delete from events where kind = $1 and log_id = $2", [kind, id]);
    await c.query("delete from branches where kind = $1 and log_id = $2", [kind, id]);
    // A session's file versions go with its log.
    if (kind === "session") await c.query("delete from blobs where scope = $1", [id]);
  }

  async readDoc(name: string): Promise<unknown> {
    const r = await this.pool.query("select json from docs where name = $1", [
      checkId("doc", name),
    ]);
    return r.rows.length ? (r.rows[0]?.json ?? null) : null;
  }

  /** Write a document whole; answers its new version (one more than the store held). */
  async writeDoc(name: string, json: unknown): Promise<number> {
    checkId("doc", name);
    // Always in a transaction: the counter's row and the document are written together.
    let version = 0;
    await this.transaction(async (c) => {
      version = await this.writeDocIn(c, name, json);
    });
    return version;
  }

  /**
   * The counter's next number. The update locks the counter's row until this transaction
   * ends, so writers take their numbers in the order they commit: once a reader has seen
   * number N, every write with a lower number is already there to be read.
   */
  private async nextDocSeq(c: PgQueryable): Promise<number> {
    const r = await c.query("update docs_head set seq = seq + 1 where id = 1 returning seq");
    if (r.rows.length) return Number(r.rows[0]?.seq);
    // A database whose schema was made before the counter and not brought up since.
    await c.query("insert into docs_head (id, seq) values (1, 0) on conflict (id) do nothing");
    const again = await c.query("update docs_head set seq = seq + 1 where id = 1 returning seq");
    return Number(again.rows[0]?.seq ?? 0);
  }

  private async writeDocIn(c: PgQueryable, name: string, json: unknown): Promise<number> {
    const body = JSON.stringify(json);
    const seq = await this.nextDocSeq(c);
    // Twice at most: a document nobody wrote yet is inserted, and when another writer
    // inserted it between the two statements the update finds it the second time round.
    for (let attempt = 0; attempt < 2; attempt++) {
      const updated = await c.query(
        "update docs set json = $2::jsonb, version = version + 1, seq = $3 where name = $1 returning version",
        [name, body, seq],
      );
      if (updated.rows.length) return Number(updated.rows[0]?.version);
      const made = await c.query(
        `insert into docs (name, json, version, seq) values ($1, $2::jsonb, 1, $3)
         on conflict (name) do nothing returning version`,
        [name, body, seq],
      );
      if (made.rows.length) return Number(made.rows[0]?.version);
    }
    throw new Error(`document ${name} could not be written`);
  }

  async listDocs(): Promise<string[]> {
    const r = await this.pool.query("select name from docs order by name");
    return r.rows.map((x) => x.name as string);
  }

  /** Every document's version, without its content. */
  async docVersions(): Promise<Map<string, number>> {
    const r = await this.pool.query("select name, version from docs");
    return new Map(r.rows.map((x) => [x.name as string, Number(x.version)]));
  }

  /** The counter's number now: every document write so far has this number or a lower one. */
  async docsHead(): Promise<number> {
    const r = await this.pool.query("select seq from docs_head where id = 1");
    return Number(r.rows[0]?.seq ?? 0);
  }

  /**
   * The documents written since the counter stood at `seq`, with their versions and the
   * highest number among them: what a second process reads to find what changed, in place of
   * every document's version.
   */
  async docsSince(seq: number): Promise<{ rows: { name: string; version: number }[]; head: number }> {
    const r = await this.pool.query(
      "select name, version, seq from docs where seq > $1 order by seq",
      [seq],
    );
    let head = seq;
    const rows = r.rows.map((x) => {
      head = Math.max(head, Number(x.seq));
      return { name: x.name as string, version: Number(x.version) };
    });
    return { rows, head };
  }

  async readDocVersioned(name: string): Promise<VersionedDoc | null> {
    const r = await this.pool.query("select json, version from docs where name = $1", [
      checkId("doc", name),
    ]);
    const row = r.rows[0];
    return row ? { name, json: row.json ?? null, version: Number(row.version) } : null;
  }

  async readDocs(): Promise<VersionedDoc[]> {
    const r = await this.pool.query("select name, json, version from docs order by name");
    return r.rows.map((x) => ({
      name: x.name as string,
      json: x.json ?? null,
      version: Number(x.version),
    }));
  }

  // ---- file versions ---------------------------------------------------------------------

  /** Keep a file version of a session; content already kept under that hash is left as it is. */
  async putBlob(scope: string, hash: string, content: string): Promise<void> {
    if (!this.fence) return this.putBlobIn(this.pool, scope, hash, content);
    await this.transaction((c) => this.putBlobIn(c, scope, hash, content));
  }

  private async putBlobIn(c: PgQueryable, scope: string, hash: string, content: string): Promise<void> {
    checkId("session", scope);
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`bad blob hash ${hash}`);
    if (Buffer.byteLength(content, "utf8") > MAX_BLOB_BYTES)
      throw new Error(`a file version holds at most ${MAX_BLOB_BYTES / (1024 * 1024)} MB`);
    await c.query(
      `insert into blobs (scope, hash, content) values ($1, $2, $3)
       on conflict (scope, hash) do nothing`,
      [scope, hash, content],
    );
  }

  /** File versions in (scope, hash) order, at most `limit`, after the one given. */
  async readBlobs(
    after: { scope: string; hash: string } | null,
    limit: number,
  ): Promise<StoredBlob[]> {
    const r = await this.pool.query(
      `select scope, hash, content from blobs
       where (scope > $1 or (scope = $1 and hash > $2)) order by scope, hash limit $3`,
      [after?.scope ?? "", after?.hash ?? "", limit],
    );
    return r.rows.map((x) => ({
      scope: x.scope as string,
      hash: x.hash as string,
      content: x.content as string,
    }));
  }

  /** One statement that the database answers, or the driver's error when it does not. */
  async ping(): Promise<void> {
    await this.pool.query("select 1 as ok");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  // ---- internals ---------------------------------------------------------------------

  private async transaction(fn: (c: PgQueryable) => Promise<void>): Promise<void> {
    const c = await this.pool.connect();
    // A connection that breaks between two statements says so with an event; unheard, that
    // ends the process. The statement that follows fails and is what the caller is told.
    const quiet = () => {};
    const events = c as unknown as {
      on?: (e: "error", fn: () => void) => void;
      removeListener?: (e: "error", fn: () => void) => void;
    };
    events.on?.("error", quiet);
    try {
      await c.query("begin");
      try {
        await this.checkFence(c);
        await fn(c);
        await c.query("commit");
      } catch (err) {
        await c.query("rollback").catch(() => {});
        throw err;
      }
    } finally {
      events.removeListener?.("error", quiet);
      c.release();
    }
  }

  /** Refuse the write this transaction is for when the store's lease is another server's now. */
  private async checkFence(c: PgQueryable): Promise<void> {
    const fence = this.fence;
    if (!fence) return;
    const idle = Math.round(fence.idleMs ?? 0);
    if (idle > 0) await c.query(`set local idle_in_transaction_session_timeout = ${idle}`);
    const r = await c.query("select holder from leases where name = $1 for share", [fence.name]);
    const holder = String(r.rows[0]?.holder ?? "");
    if (holder !== fence.holder) throw new StoreLostError();
  }

  /**
   * An append never replaces another writer's event. The insert itself leaves a different
   * event at the same seq alone (`putEvents`, guarded), so two writers cannot both win; this
   * then reads back what the log holds at these seqs, and when it is not what was sent the
   * whole append is refused (the transaction rolls back) and what was stored first stays.
   * The same event sent again (a second flush of the same tail) is not a conflict.
   */
  private async refuseOverwrite(
    c: PgQueryable,
    kind: LogKind,
    id: string,
    events: ChainEvent[],
  ): Promise<void> {
    const firstSeq = new Map<string, number>();
    for (const e of events)
      firstSeq.set(e.branch, Math.min(firstSeq.get(e.branch) ?? e.seq, e.seq));
    for (const [branch, seq] of firstSeq) {
      const held = await c.query(
        `select seq, event from events
         where kind = $1 and log_id = $2 and branch = $3 and seq >= $4`,
        [kind, id, branch, seq],
      );
      const ids = new Map(held.rows.map((r) => [Number(r.seq), (r.event as ChainEvent).id]));
      for (const e of events) {
        if (e.branch !== branch) continue;
        const was = ids.get(e.seq);
        if (was !== undefined && was !== e.id)
          throw new StoreConflictError(
            `another writer already stored event ${e.seq} of branch ${branch} in ${kind} ${id}`,
          );
      }
    }
  }

  private async putBranches(
    c: PgQueryable,
    kind: LogKind,
    id: string,
    branches: BranchMeta[],
    firstOrd = 0,
  ): Promise<void> {
    for (const [i, b] of branches.entries())
      await c.query(UPSERT_BRANCH, [
        kind,
        id,
        b.name,
        b.parent,
        b.forkPoint,
        b.createdSeq,
        firstOrd + i,
      ]);
  }

  private async putEvents(
    c: PgQueryable,
    kind: LogKind,
    id: string,
    events: ChainEvent[],
    /** An append: an event already at a seq is replaced only by itself, never by another. */
    guarded = false,
  ): Promise<void> {
    const only = guarded ? " where events.event->>'id' = excluded.event->>'id'" : "";
    for (let at = 0; at < events.length; at += CHUNK) {
      const chunk = events.slice(at, at + CHUNK);
      const values: unknown[] = [];
      const tuples = chunk.map((e, i) => {
        const n = i * 5;
        values.push(kind, id, e.branch, e.seq, JSON.stringify(e));
        return `($${n + 1}, $${n + 2}, $${n + 3}, $${n + 4}, $${n + 5}::jsonb)`;
      });
      await c.query(
        `insert into events (kind, log_id, branch, seq, event) values ${tuples.join(", ")}
         on conflict (kind, log_id, branch, seq) do update set event = excluded.event${only}`,
        values,
      );
    }
  }
}

/** The id a write names, for the same check every single write makes. */
function idOf(o: StoreOp): string {
  return o.op === "writeDoc" ? o.name : o.op === "putBlob" ? o.scope : o.id;
}

/** jsonb forgets key order; put the chain fields back in the order the kernel writes them. */
function orderedEvent(raw: unknown): ChainEvent {
  const e = raw as ChainEvent & Record<string, unknown>;
  const { id, prev, seq, branch, ts, actor, kind, payload, ...rest } = e;
  return { id, prev, seq, branch, ts, actor, kind, payload, ...rest } as ChainEvent;
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  // Postgres: the server is going down, coming up or out of connections.
  "57P01",
  "57P02",
  "57P03",
  "53300",
]);

/**
 * Whether an error says the database could not be reached (it restarted, failed over, stalled
 * or dropped the connection) rather than that it refused what it was asked. The first kind is
 * worth trying again for as long as it takes; the second is not.
 */
export function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string") {
    if (NETWORK_CODES.has(code)) return true;
    // Class 08: connection exceptions.
    if (/^08[0-9A-Z]{3}$/.test(code)) return true;
  }
  return /connection terminated|connection (was )?(closed|ended|lost)|timeout exceeded when trying to connect|client has encountered a connection error|not queryable|the database system is (starting up|shutting down|in recovery)|terminating connection/i.test(
    err.message,
  );
}
