/**
 * One process serves a database at a time. The hosts fold their logs in memory and write
 * through (mirror.ts), which is sound only while nobody else writes the same database: two
 * processes would each append their own event at the same place and neither would see the
 * other's. So a process takes the store's lease before it loads anything, keeps it while it
 * serves, and gives it back when it closes:
 *
 * - a second process that finds the lease held does not open the store (`StoreBusyError`);
 *   whoever runs it answers "try again in a moment" until the first is gone;
 * - a holder that stops renewing (it crashed, or it was frozen) loses the lease when it runs
 *   out, and the next process takes it and loads the database as it then is;
 * - a holder that comes back after someone else took the lease finds out at its next renewal
 *   (the lease names its holder), is told through `onLost`, and must stop: what it holds in
 *   memory is older than the database.
 *
 * The lease is a row; nothing here needs more of the database than one statement at a time.
 */
import { randomBytes } from "node:crypto";
import type { LeaseState } from "./postgresStore.js";
import { StoreBusyError } from "./types.js";

/** The part of a store the lease needs (`PostgresStore` has it). */
export interface LeaseHost {
  tryLease(name: string, holder: string, ttlMs: number, now?: number): Promise<LeaseState>;
  renewLease(name: string, holder: string, ttlMs: number, now?: number): Promise<boolean>;
  releaseLease(name: string, holder: string): Promise<void>;
}

export interface LeaseOptions {
  /** The lease's name; one per database. */
  name?: string | undefined;
  /** How long the lease lasts without a renewal; 15 seconds by default. */
  ttlMs?: number | undefined;
  /**
   * How long to wait for a holder that has stopped renewing to run out; by default a little
   * more than one lease. A holder that renews meanwhile is alive, and the wait ends at once.
   */
  waitMs?: number | undefined;
  /** Called once when the lease turns out to be someone else's: the process must stop serving. */
  onLost?: (() => void) | undefined;
  log?: ((line: string) => void) | undefined;
  /** The clock and the pause between attempts; tests inject them. */
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export const DEFAULT_LEASE_TTL_MS = 15_000;
const LEASE_NAME = "server";

export class StoreLease {
  /** This process, as the lease names it. */
  readonly holder = randomBytes(9).toString("base64url");
  private readonly name: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private validUntil = 0;
  private lost = false;
  private released = false;
  private timer: NodeJS.Timeout | null = null;
  private renewing: Promise<boolean> | null = null;

  private constructor(
    private readonly host: LeaseHost,
    private readonly opts: LeaseOptions,
  ) {
    this.name = opts.name ?? LEASE_NAME;
    this.ttlMs = opts.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? (() => {});
  }

  /**
   * Take the lease, or throw `StoreBusyError` when a live process holds it. A holder that is
   * no longer renewing is waited out; one that renews while we wait is alive.
   */
  static async acquire(host: LeaseHost, opts: LeaseOptions = {}): Promise<StoreLease> {
    const lease = new StoreLease(host, opts);
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = lease.now() + (opts.waitMs ?? lease.ttlMs + 3000);
    let seen: LeaseState | null = null;
    for (;;) {
      const at = lease.now();
      const state = await host.tryLease(lease.name, lease.holder, lease.ttlMs, at);
      if (state.held) {
        lease.validUntil = at + lease.ttlMs;
        lease.keep();
        return lease;
      }
      // The same holder with a later end renewed while we waited: it is serving.
      const renewed = seen !== null && seen.holder === state.holder && state.until > seen.until;
      if (renewed || lease.now() >= deadline) throw new StoreBusyError(state.holder, state.until);
      seen = state;
      await sleep(Math.min(1000, Math.max(50, state.until - lease.now() + 20)));
    }
  }

  /**
   * Whether this process may serve right now. While the lease is well in date this answers at
   * once; close to its end (a process that was frozen wakes up there) it renews first.
   */
  holds(): Promise<boolean> {
    if (this.lost || this.released) return Promise.resolve(false);
    if (this.now() < this.validUntil - this.ttlMs / 3) return Promise.resolve(true);
    return this.renew();
  }

  /** Give the lease back; the process serves nothing after this. */
  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.lost) await this.host.releaseLease(this.name, this.holder);
  }

  private keep(): void {
    this.timer = setInterval(() => void this.renew(), Math.max(250, this.ttlMs / 3));
    this.timer.unref();
  }

  private renew(): Promise<boolean> {
    if (this.lost || this.released) return Promise.resolve(false);
    if (this.renewing) return this.renewing;
    const at = this.now();
    this.renewing = this.host
      .renewLease(this.name, this.holder, this.ttlMs, at)
      .then((mine) => {
        if (mine) this.validUntil = at + this.ttlMs;
        else this.lose();
        return mine;
      })
      .catch((err: unknown) => {
        // The database did not answer: the lease is ours until it runs out, not after.
        this.log(`store: lease not renewed: ${err instanceof Error ? err.message : String(err)}`);
        return this.now() < this.validUntil;
      })
      .finally(() => {
        this.renewing = null;
      });
    return this.renewing;
  }

  private lose(): void {
    if (this.lost) return;
    this.lost = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.log("store: another server took the store's lease; this one stops serving");
    this.opts.onLost?.();
  }
}
