/**
 * A workspace's recorded audit rows (governance.ts): the runs and acts that have no log of
 * their own. They are kept in documents of 500, `audit-rows.<workspace>.<n>`, added to and
 * never dropped, so the trail has no cap.
 *
 * Nothing here holds a workspace's rows. A reader walks the documents one at a time; the last
 * document of each workspace (the one a new row is added to) and a few that were read lately
 * are kept, and no more than `window` documents in all, however long the trail is. How many
 * rows a workspace has is counted from the names of its documents and the length of the last.
 */
import type { AuditRow } from "./audit.js";
import type { LiveStore } from "./store/index.js";

/** Recorded rows are kept in documents of this many: one more row rewrites one of them. */
export const AUDIT_ROWS_CHUNK = 500;
export const AUDIT_ROWS_DOC = "audit-rows";
/** `audit-rows.<workspace>.<n>`: the nth document of a workspace's recorded rows. */
export const AUDIT_ROWS_PREFIX = `${AUDIT_ROWS_DOC}.`;
/** Documents of rows kept in memory at once, over every workspace: 16 are 8,000 rows. */
export const AUDIT_ROWS_WINDOW = 16;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class RecordedRows {
  /** Documents each workspace has, by the key its documents are named with. */
  private chunks = new Map<string, number>();
  /** Rows each workspace has recorded, once counted. */
  private readonly counts = new Map<string, number>();
  /** The documents in memory, oldest read first: `name -> rows`. */
  private readonly held = new Map<string, AuditRow[]>();
  /** Documents read from the store since this was made (what a test and a measure read). */
  reads = 0;

  constructor(
    private readonly store: Pick<LiveStore, "readDoc" | "writeDoc" | "listDocs">,
    private readonly keyOf: (orgId: string) => string,
    private readonly window = AUDIT_ROWS_WINDOW,
  ) {
    this.reset();
  }

  /** Forget what is held and count the documents again (another process wrote the store). */
  reset(): void {
    this.held.clear();
    this.counts.clear();
    const chunks = new Map<string, number>();
    for (const name of this.store.listDocs()) {
      if (!name.startsWith(AUDIT_ROWS_PREFIX)) continue;
      const dot = name.lastIndexOf(".");
      const n = Number(name.slice(dot + 1));
      if (dot <= AUDIT_ROWS_PREFIX.length - 1 || !Number.isInteger(n) || n < 0) continue;
      const key = name.slice(AUDIT_ROWS_PREFIX.length, dot);
      chunks.set(key, Math.max(chunks.get(key) ?? 0, n + 1));
    }
    this.chunks = chunks;
  }

  /** How many documents are in memory right now. */
  get inMemory(): number {
    return this.held.size;
  }

  private name(orgId: string, n: number): string {
    return `${AUDIT_ROWS_PREFIX}${this.keyOf(orgId)}.${n}`;
  }

  private chunkCount(orgId: string): number {
    return this.chunks.get(this.keyOf(orgId)) ?? 0;
  }

  /** The rows of one document, from memory or the store; the least lately read one is let go. */
  private chunk(orgId: string, n: number): AuditRow[] {
    const name = this.name(orgId, n);
    const had = this.held.get(name);
    if (had) {
      this.held.delete(name);
      this.held.set(name, had);
      return had;
    }
    const doc = this.store.readDoc(name);
    this.reads += 1;
    const rows =
      isRecord(doc) && doc.orgId === orgId && Array.isArray(doc.rows)
        ? [...(doc.rows as AuditRow[])]
        : [];
    return this.hold(name, rows);
  }

  /** Keep a document in memory as the one read last, and let the least lately read ones go. */
  private hold(name: string, rows: AuditRow[]): AuditRow[] {
    this.held.set(name, rows);
    while (this.held.size > Math.max(1, this.window)) {
      const oldest = this.held.keys().next().value;
      if (oldest === undefined) break;
      this.held.delete(oldest);
    }
    return rows;
  }

  private write(orgId: string, n: number, rows: AuditRow[]): void {
    this.store.writeDoc(this.name(orgId, n), { orgId, rows });
  }

  /** How many rows a workspace has recorded. */
  count(orgId: string): number {
    const had = this.counts.get(orgId);
    if (had !== undefined) return had;
    const chunks = this.chunkCount(orgId);
    const n =
      chunks === 0 ? 0 : (chunks - 1) * AUDIT_ROWS_CHUNK + this.chunk(orgId, chunks - 1).length;
    this.counts.set(orgId, n);
    return n;
  }

  /** Add rows after the last one: the last document is rewritten, and a new one begun when it is full. */
  append(orgId: string, rows: readonly AuditRow[]): void {
    let at = this.count(orgId);
    let i = 0;
    while (i < rows.length) {
      const n = Math.floor(at / AUDIT_ROWS_CHUNK);
      const chunk = n < this.chunkCount(orgId) ? this.chunk(orgId, n) : this.begin(orgId, n);
      const room = AUDIT_ROWS_CHUNK - chunk.length;
      const part = rows.slice(i, i + room);
      chunk.push(...part);
      this.write(orgId, n, chunk);
      i += part.length;
      at += part.length;
    }
    this.counts.set(orgId, at);
  }

  private begin(orgId: string, n: number): AuditRow[] {
    this.chunks.set(this.keyOf(orgId), n + 1);
    return this.hold(this.name(orgId, n), []);
  }

  /** The row at `index` in the order they were recorded, or undefined. */
  at(orgId: string, index: number): AuditRow | undefined {
    if (index < 0 || index >= this.count(orgId)) return undefined;
    return this.chunk(orgId, Math.floor(index / AUDIT_ROWS_CHUNK))[index % AUDIT_ROWS_CHUNK];
  }

  /** Put another row in the place of the one at `index`; its document is rewritten. */
  replace(orgId: string, index: number, row: AuditRow): void {
    if (index < 0 || index >= this.count(orgId)) return;
    const n = Math.floor(index / AUDIT_ROWS_CHUNK);
    const chunk = this.chunk(orgId, n);
    chunk[index % AUDIT_ROWS_CHUNK] = row;
    this.write(orgId, n, chunk);
  }

  /** Every row of a workspace in the order they were recorded, one document at a time. */
  *each(orgId: string): Generator<AuditRow, void, undefined> {
    const chunks = this.chunkCount(orgId);
    for (let n = 0; n < chunks; n++) {
      // A copy of the document's rows: what the caller does meanwhile may let the document go.
      for (const row of [...this.chunk(orgId, n)]) yield row;
    }
  }
}
