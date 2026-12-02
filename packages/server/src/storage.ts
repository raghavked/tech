/**
 * Disk persistence: the serialized log as JSON and blobs by hash. Writes are atomic
 * (temp file + rename) so a crash never leaves a half-written log.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type BlobStore, blobHash, MemoryBlobStore, type SerializedLog } from "@henosis/kernel";
import type { LiveStore } from "./store/types.js";

export class FileBlobStore extends MemoryBlobStore {
  constructor(private readonly dir: string) {
    super();
    mkdirSync(dir, { recursive: true });
    for (const name of readdirSync(dir)) {
      if (/^[0-9a-f]{64}$/.test(name)) this.blobs.set(name, readFileSync(join(dir, name), "utf8"));
    }
  }
  override put(content: string): string {
    const h = super.put(content);
    const path = join(this.dir, h);
    if (!existsSync(path)) atomicWrite(path, content);
    return h;
  }
}

/** The part of a store that keeps file versions (a database's mirror has it; a folder does not). */
type BlobHome = Required<Pick<LiveStore, "blobsOf" | "putBlob">>;

/**
 * A session's file versions kept with the store (a database), with the folder on this
 * machine as a copy. The database is the one that lasts: a machine that starts with an empty
 * folder is given every version back, and a folder that holds versions the database lacks
 * (written before files were kept there) hands them over the first time the session opens.
 */
export class StoreBlobStore extends FileBlobStore {
  constructor(
    dir: string,
    private readonly home: BlobHome,
    private readonly scope: string,
    log: (line: string) => void = () => {},
  ) {
    super(dir);
    const kept = home.blobsOf(scope);
    for (const [hash, content] of kept) {
      if (this.blobs.has(hash)) continue;
      this.blobs.set(hash, content);
      atomicWrite(join(dir, hash), content);
    }
    for (const [hash, content] of [...this.blobs]) {
      if (kept.has(hash)) continue;
      try {
        home.putBlob(scope, hash, content);
      } catch (err) {
        // Larger than a database row may be: it stays on this disk only, and the log says so.
        log(
          `blobs: ${scope}/${hash.slice(0, 12)} stays on this disk only (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
  }

  override put(content: string): string {
    // The database first: a version it refuses (too large) is refused here too, before the
    // session records a file whose content would not survive this machine.
    this.home.putBlob(this.scope, blobHash(content), content);
    return super.put(content);
  }
}

/** Where a session's file versions live: with the store when it keeps them, else in its folder. */
export function blobStoreFor(
  store: LiveStore | undefined,
  root: string,
  sessionId: string,
  log?: (line: string) => void,
): BlobStore {
  const dir = join(sessionDir(root, sessionId), "blobs");
  if (!store?.blobsOf || !store.putBlob) return new FileBlobStore(dir);
  const home: BlobHome = {
    blobsOf: (scope) => store.blobsOf?.(scope) ?? new Map(),
    putBlob: (scope, hash, content) => store.putBlob?.(scope, hash, content),
  };
  return new StoreBlobStore(dir, home, sessionId, log);
}

/**
 * One file version of a session that is not open: from the store when it keeps them, else
 * from the folder. Undefined when neither has it, or it is larger than `maxBytes`.
 */
export function readBlob(
  store: LiveStore | undefined,
  root: string,
  sessionId: string,
  hash: string,
  maxBytes = Number.POSITIVE_INFINITY,
): string | undefined {
  if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
  const held = store?.blobsOf?.(sessionId).get(hash);
  if (held !== undefined) return Buffer.byteLength(held, "utf8") > maxBytes ? undefined : held;
  const path = join(sessionDir(root, sessionId), "blobs", hash);
  try {
    if (!existsSync(path) || statSync(path).size > maxBytes) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** A document a server on a database used to keep as a file on its own disk; null when absent. */
export function legacyDoc(root: string | undefined, name: string): unknown {
  if (!root) return null;
  const path = join(root, `${name}.json`);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

export function sessionDir(root: string, sessionId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(sessionId))
    throw new Error(`bad session id ${sessionId}`);
  return join(root, "sessions", sessionId);
}

export function readLog(dir: string): SerializedLog | null {
  const path = join(dir, "log.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as SerializedLog;
}

export function writeLog(dir: string, log: SerializedLog): void {
  mkdirSync(dir, { recursive: true });
  atomicWrite(join(dir, "log.json"), JSON.stringify(log));
}

export function listSessions(root: string): string[] {
  const dir = join(root, "sessions");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => existsSync(join(dir, n, "log.json")));
}
