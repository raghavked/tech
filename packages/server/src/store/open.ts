/**
 * Choosing a store from the command line: `henosis serve --store file|postgres`, and the two
 * ends of `henosis migrate`. A folder is a `LiveStore` as it is; a database is opened,
 * given its schema and mirrored into memory.
 */
import { resolve } from "node:path";
import { FileStore } from "./fileStore.js";
import { DEFAULT_LEASE_TTL_MS, StoreLease } from "./lease.js";
import { MirrorStore } from "./mirror.js";
import { PostgresStore } from "./postgresStore.js";
import type { LiveStore, Store } from "./types.js";

export type StoreKind = "file" | "postgres";

export interface OpenStoreOptions {
  /** The store root for `file` (and for blobs in every edition). */
  root: string;
  /** Overrides `HENOSIS_DATABASE_URL` for `postgres`. */
  databaseUrl?: string | undefined;
  log?: ((line: string) => void) | undefined;
  /**
   * `postgres`: called when another process took the store's lease from this one, which must
   * then stop serving (its memory is older than the database). A server ends its process.
   */
  onLost?: (() => void) | undefined;
  /**
   * `postgres`: the build this process runs (a deployment id), and what to do when a process of
   * another build asks for the store: close and end. See `LeaseOptions.generation`.
   */
  generation?: string | undefined;
  onYield?: (() => void) | undefined;
  /** `postgres`: how long to wait for a holder that stopped renewing; see `LeaseOptions.waitMs`. */
  leaseWaitMs?: number | undefined;
  /** `postgres`: how long the lease lasts without a renewal, and how often it is renewed. */
  leaseTtlMs?: number | undefined;
  leaseRenewMs?: number | undefined;
  /**
   * `postgres`: a standby. While a live server holds the store this one waits (and
   * `onWaiting` is called once), and it takes the store when that server is gone.
   */
  standby?: boolean | undefined;
  onWaiting?: ((holder: string) => void) | undefined;
  /** `postgres`: called once this process has the lease and begins to read the database. */
  onLoading?: (() => void) | undefined;
  /**
   * `postgres`: false opens the database beside whoever serves it, without the lease. For a
   * short-lived reader (`henosis digest`), never for a server.
   */
  lease?: boolean | undefined;
}

export function storeKindOf(value: string): StoreKind {
  if (value === "file" || value === "postgres") return value;
  throw new Error(`unknown store "${value}"; use file or postgres`);
}

/**
 * The store a server runs on. A database is served by one process at a time: the lease is
 * taken first (a `StoreBusyError` when a live server holds it), then everything is loaded, so
 * what is in memory is the database as it was once nobody else could write it.
 */
export async function openLiveStore(kind: StoreKind, opts: OpenStoreOptions): Promise<LiveStore> {
  if (kind === "file") return new FileStore(resolve(opts.root));
  const pg = await PostgresStore.connect(opts.databaseUrl);
  try {
    await pg.ensureSchema();
    if (opts.lease === false) return watch(pg, await MirrorStore.open(pg, { log: opts.log }));
    return await mirrorWithLease(pg, opts);
  } catch (err) {
    await pg.close().catch(() => {});
    throw err;
  }
}

/** Take a database's lease and mirror it; the lease is given back when the mirror closes. */
export async function mirrorWithLease(
  pg: PostgresStore,
  opts: Pick<
    OpenStoreOptions,
    | "log"
    | "onLost"
    | "leaseWaitMs"
    | "leaseTtlMs"
    | "leaseRenewMs"
    | "standby"
    | "onWaiting"
    | "onLoading"
    | "generation"
    | "onYield"
  > = {},
): Promise<MirrorStore> {
  const stop = () => opts.onLost?.();
  const lease = await StoreLease.acquire(pg, {
    log: opts.log,
    onLost: stop,
    generation: opts.generation,
    onYield: opts.onYield,
    ...(opts.leaseWaitMs !== undefined ? { waitMs: opts.leaseWaitMs } : {}),
    ...(opts.leaseTtlMs !== undefined ? { ttlMs: opts.leaseTtlMs } : {}),
    ...(opts.leaseRenewMs !== undefined ? { renewMs: opts.leaseRenewMs } : {}),
    ...(opts.standby ? { patient: true, onWaiting: opts.onWaiting } : {}),
  });
  opts.onLoading?.();
  // From here every write of this process is checked against the lease, in the database.
  // A write that sits idle for a whole lease (its server is frozen) is ended by the database,
  // so it does not hold up the server that takes over.
  pg.fence = {
    name: lease.name,
    holder: lease.holder,
    idleMs: opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
  };
  try {
    // A write the database refused means another process wrote first: the same end as a lost
    // lease. So does a write it could not store though it answered: memory is then ahead of it.
    const mirror = await MirrorStore.open(pg, {
      log: opts.log,
      lease,
      onConflict: stop,
      onFailed: stop,
    });
    lease.onError = (err) => mirror.trouble(err);
    return watch(pg, mirror);
  } catch (err) {
    await lease.release().catch(() => {});
    throw err;
  }
}

/**
 * A pooled connection that breaks while idle (the database restarted) is reported to the
 * mirror, which says "away" and asks until the database answers, instead of ending the process.
 */
function watch(pg: PostgresStore, mirror: MirrorStore): MirrorStore {
  pg.onPoolError = (err) => mirror.trouble(err);
  return mirror;
}

/** One end of a migration: `postgres`, or a folder. */
export async function openStoreEnd(
  spec: string,
  opts: { databaseUrl?: string | undefined },
): Promise<Store> {
  if (spec === "postgres") {
    const pg = await PostgresStore.connect(opts.databaseUrl);
    await pg.ensureSchema();
    return pg;
  }
  return new FileStore(resolve(spec));
}
