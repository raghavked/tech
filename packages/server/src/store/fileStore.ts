/**
 * FileStore: the Starter edition's store, a folder of JSON files written atomically. The
 * layout is the one every existing store folder has, byte for byte:
 *
 *   sessions/<id>/log.json      the session log (and blobs/<sha256> beside it)
 *   projects/<id>/ledger.json   the project ledger
 *   memory/<id>.json            an organisation's memory
 *   chat/<id>.json              an organisation's chat
 *   orgs.json, users.json, push.json   documents
 *
 * It is a `Store` and a `LiveStore` at once: every method answers synchronously. An append
 * rewrites the file from a copy of the log kept in memory, so a flush never re-reads the disk.
 * Only the logs this process writes are kept that way, and only while their host is open
 * (`releaseLog`). A log that is only read (a page of the
 * audit trail reads thousands) is handed over and let go, but for the few read last, so a
 * log that is opened and then written is not read from the disk twice.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { BranchMeta, ChainEvent } from "@henosis/kernel";
import { atomicWrite, listSessions, sessionDir } from "../storage.js";
import {
  type AnyLog,
  applyAppend,
  checkId,
  copyLog,
  emptyLog,
  type LiveStore,
  type LogKind,
  type Store,
  StoreConflictError,
  type StoredBlob,
} from "./types.js";

/** Hand-edited documents keep the pretty layout they always had; the rest are compact. */
const PRETTY_DOCS = new Set(["orgs", "users"]);

/** Logs kept after a read in case a write follows (a session being opened). */
const READS_KEPT = 16;

export class FileStore implements Store, LiveStore {
  /** The logs this process has written, per kind/id; an append extends one and rewrites the file. */
  private readonly logs = new Map<string, AnyLog>();
  /** The logs read last and not written since: at most `READS_KEPT` of them. */
  private readonly reads = new Map<string, AnyLog>();

  constructor(readonly root: string) {}

  /** Where a log of this kind lives. */
  logPath(kind: LogKind, id: string): string {
    checkId(kind, id);
    switch (kind) {
      case "session":
        return join(sessionDir(this.root, id), "log.json");
      case "ledger":
        return join(this.root, "projects", id, "ledger.json");
      case "memory":
        return join(this.root, "memory", `${id}.json`);
      case "chat":
        return join(this.root, "chat", `${id}.json`);
    }
  }

  docPath(name: string): string {
    return join(this.root, `${checkId("doc", name)}.json`);
  }

  readLog(kind: LogKind, id: string): AnyLog | null {
    const path = this.logPath(kind, id);
    if (!existsSync(path)) return null;
    const log = JSON.parse(readFileSync(path, "utf8")) as AnyLog;
    const key = `${kind}/${id}`;
    if (this.logs.has(key)) this.logs.set(key, log);
    else {
      this.reads.delete(key);
      this.reads.set(key, log);
      if (this.reads.size > READS_KEPT) {
        const oldest = this.reads.keys().next().value;
        if (oldest !== undefined) this.reads.delete(oldest);
      }
    }
    return copyLog(log);
  }

  /**
   * The host that wrote a log let go of it: the copy kept for its appends is dropped. Every
   * append was written to the file as it was made, so the file is whole; a later append
   * reads it again.
   */
  releaseLog(kind: LogKind, id: string): void {
    this.logs.delete(`${kind}/${id}`);
  }

  /** How many logs are held in memory: the ones written here, and the few read last. */
  logsHeld(): { written: number; read: number } {
    return { written: this.logs.size, read: this.reads.size };
  }

  writeLog(kind: LogKind, id: string, log: AnyLog): void {
    const kept = copyLog(log);
    this.reads.delete(`${kind}/${id}`);
    this.logs.set(`${kind}/${id}`, kept);
    this.persist(kind, id, kept);
  }

  /** Write a log the folder must not hold yet; one that is already there is left as it is. */
  createLog(kind: LogKind, id: string, log: AnyLog): void {
    if (existsSync(this.logPath(kind, id)))
      throw new StoreConflictError(`the store already holds a ${kind} log called ${id}`);
    this.writeLog(kind, id, log);
  }

  appendEvents(kind: LogKind, id: string, events: ChainEvent[], branches?: BranchMeta[]): void {
    const key = `${kind}/${id}`;
    let log = this.logs.get(key);
    if (!log) {
      // Read a moment ago (the session was just opened): that copy is the file's content.
      log = this.reads.get(key);
      this.reads.delete(key);
      if (!log) {
        const path = this.logPath(kind, id);
        log = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as AnyLog) : emptyLog();
      }
      this.logs.set(key, log);
    }
    applyAppend(log, events, branches);
    this.persist(kind, id, log);
  }

  listLogs(kind: LogKind): string[] {
    switch (kind) {
      case "session":
        return listSessions(this.root).sort();
      case "ledger": {
        const dir = join(this.root, "projects");
        if (!existsSync(dir)) return [];
        return readdirSync(dir)
          .filter((n) => existsSync(join(dir, n, "ledger.json")))
          .sort();
      }
      case "memory":
      case "chat": {
        const dir = join(this.root, kind);
        if (!existsSync(dir)) return [];
        return readdirSync(dir)
          .filter((n) => n.endsWith(".json"))
          .map((n) => basename(n, ".json"))
          .sort();
      }
    }
  }

  /** The file goes; a session's folder (its blobs) is left for whoever deletes the session. */
  deleteLog(kind: LogKind, id: string): void {
    const path = this.logPath(kind, id);
    this.logs.delete(`${kind}/${id}`);
    this.reads.delete(`${kind}/${id}`);
    rmSync(path, { force: true });
  }

  readDoc(name: string): unknown {
    const path = this.docPath(name);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8"));
  }

  writeDoc(name: string, json: unknown): void {
    mkdirSync(this.root, { recursive: true });
    atomicWrite(
      this.docPath(name),
      PRETTY_DOCS.has(name) ? `${JSON.stringify(json, null, 2)}\n` : JSON.stringify(json),
    );
  }

  listDocs(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".json"))
      .map((d) => basename(d.name, ".json"))
      .sort();
  }

  /**
   * A session's file versions, as the folder keeps them (`sessions/<id>/blobs/<sha256>`), a
   * page at a time in the order of session then hash: what `henosis migrate` copies into a
   * database. A running server reads and writes them through storage.ts, not through here.
   */
  readBlobs(after: { scope: string; hash: string } | null, limit: number): StoredBlob[] {
    const out: StoredBlob[] = [];
    const dir = join(this.root, "sessions");
    if (!existsSync(dir)) return out;
    for (const scope of readdirSync(dir).sort()) {
      if (after && scope < after.scope) continue;
      const blobs = join(dir, scope, "blobs");
      if (!existsSync(blobs)) continue;
      for (const hash of readdirSync(blobs).sort()) {
        if (!/^[0-9a-f]{64}$/.test(hash)) continue;
        if (after && scope === after.scope && hash <= after.hash) continue;
        out.push({ scope, hash, content: readFileSync(join(blobs, hash), "utf8") });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  /** Keep a file version of a session in its folder; one already kept is left as it is. */
  putBlob(scope: string, hash: string, content: string): void {
    checkId("session", scope);
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`bad blob hash ${hash}`);
    const path = join(this.root, "sessions", scope, "blobs", hash);
    if (existsSync(path)) return;
    mkdirSync(dirname(path), { recursive: true });
    atomicWrite(path, content);
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.logs.clear();
    this.reads.clear();
    return Promise.resolve();
  }

  private persist(kind: LogKind, id: string, log: AnyLog): void {
    const path = this.logPath(kind, id);
    mkdirSync(dirname(path), { recursive: true });
    atomicWrite(path, JSON.stringify(log));
  }
}
