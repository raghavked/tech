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
 *   memory is older than the database;
 * - a new build asks a holder of an older one to hand over (`generation`): on a platform that
 *   keeps the old deployment's instance alive while its sockets are open, the new deployment
 *   would otherwise answer "try again" until the last of them closed. The asker leaves a note
 *   beside the lease; the holder reads it before each renewal and, when the note is from
 *   another build, closes its clients and gives the lease back (`onYield`). Two instances of
 *   one build never ask each other, so they cannot pass the store back and forth.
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
  /** Leave (or refresh) a note under `name`: `who` wants the lease, until the note runs out. */
  askLease?(name: string, who: string, ttlMs: number, now?: number): Promise<void>;
  /** Who left a note under `name` that has not run out; null when nobody did. */
  askedLease?(name: string, now?: number): Promise<string | null>;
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
  /**
   * The build this process runs (a deployment id). A process that names one asks a holder of
   * another build to hand over, and hands over itself when a process of another build asks.
   */
  generation?: string | undefined;
  /**
   * Called once when a process of another build asked for the lease: close the clients, close
   * the store (which gives the lease back) and end. Without it this process never hands over.
   */
  onYield?: (() => void) | undefined;
  log?: ((line: string) => void) | undefined;
  /** Called with what the database threw when a renewal could not reach it. */
  onError?: ((err: unknown) => void) | undefined;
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
  private yielding = false;
  private readonly generation: string | null;
  private timer: NodeJS.Timeout | null = null;
  private renewing: Promise<boolean> | null = null;
  /** Told when a renewal could not reach the database (the mirror then asks until it answers). */
  onError: ((err: unknown) => void) | null = null;

  private constructor(
    private readonly host: LeaseHost,
    private readonly opts: LeaseOptions,
  ) {
    this.name = opts.name ?? LEASE_NAME;
    this.ttlMs = opts.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? (() => {});
    this.generation = opts.generation?.trim() || null;
    this.onError = opts.onError ?? null;
  }

  /** Where a process that wants this lease leaves its note. */
  private get askName(): string {
    return `${this.name}:next`;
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
    let renewals = 0;
    for (;;) {
      const at = lease.now();
      const state = await host.tryLease(lease.name, lease.holder, lease.ttlMs, at);
      if (state.held) {
        lease.validUntil = at + lease.ttlMs;
        // The note this process may have left is answered: nobody should act on it again.
        if (seen !== null && lease.generation)
          await host.releaseLease(lease.askName, lease.generation).catch(() => {});
        lease.keep();
        return lease;
      }
      // The same holder with a later end renewed while we waited: it is serving. A process that
      // left a note allows one renewal more, since the first may have begun before the note.
      const renewed = seen !== null && seen.holder === state.holder && state.until > seen.until;
      if (renewed) renewals += 1;
      const alive = renewals > (lease.generation && host.askLease ? 1 : 0);
      if (alive || lease.now() >= deadline) throw new StoreBusyError(state.holder, state.until);
      seen = state;
      // A holder of another build hands over when it reads this; one of this build ignores it.
      if (lease.generation && host.askLease)
        await host.askLease(lease.askName, lease.generation, lease.ttlMs, at).catch(() => {});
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
    this.timer = setInterval(() => void this.tick(), Math.max(250, this.ttlMs / 3));
    this.timer.unref();
  }

  /** Between renewals: hand over to a newer build that asked, else keep the lease. */
  private async tick(): Promise<void> {
    if (this.lost || this.released || this.yielding) return;
    if (this.generation && this.opts.onYield && this.host.askedLease) {
      const who = await this.host.askedLease(this.askName, this.now()).catch(() => null);
      if (who && who !== this.generation) {
        // Not renewed again: what is left of the lease is the time the close has to finish.
        this.yielding = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.log(`store: build ${who} asked for the store; this one hands over`);
        this.opts.onYield();
        return;
      }
    }
    await this.renew();
  }

  private renew(): Promise<boolean> {
    if (this.lost || this.released) return Promise.resolve(false);
    // Handing over: the lease is this process's until it runs out, and is not made longer.
    if (this.yielding) return Promise.resolve(this.now() < this.validUntil);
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
        this.onError?.(err);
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
