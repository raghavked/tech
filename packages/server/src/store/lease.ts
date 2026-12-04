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
 *   out, and the next process takes it and loads the database as it then is. A standby
 *   (`patient`) is that next process started ahead of time: it waits for as long as the holder
 *   lives, asking about once a second, and takes the lease within a moment of its end;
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
 *
 * Whose clock. The row's end is a time, and two servers on two machines would each read it on
 * their own clock: a standby whose clock ran ahead would take the store from a live server.
 * So a process measures how far its clock is from the database's (`LeaseHost.clock`) when it
 * asks for the lease and before each renewal, and writes and compares the database's time.
 * What it believes about its own hold (`validUntil`) is counted on its own clock from the
 * moment before it asked, which can only be early.
 *
 * How long. `ttlMs` is how long a server that died is waited for, at most, and also how long a
 * live server may go without reaching the database (a pause, a stalled disk, a network cut)
 * before it must stop serving and end. Shorter means a faster takeover and a server that gives
 * up sooner; `renewMs` (a third of the lease by default) is how often it asks.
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
  /** The database's own time in milliseconds; a host without one is measured on this process's clock. */
  clock?(): Promise<number>;
}

export interface LeaseOptions {
  /** The lease's name; one per database. */
  name?: string | undefined;
  /** How long the lease lasts without a renewal; 15 seconds by default. */
  ttlMs?: number | undefined;
  /** How often the holder renews; a third of the lease by default, and never more than half. */
  renewMs?: number | undefined;
  /**
   * A standby: do not give up while a live process holds the lease. Wait, asking about once a
   * second, and take it when the holder is gone. A database that does not answer meanwhile is
   * asked again. `onWaiting` is called once, the first time the holder turns out to be alive.
   */
  patient?: boolean | undefined;
  onWaiting?: ((holder: string) => void) | undefined;
  /** A standby stops waiting when this answers true (the process is closing). */
  cancelled?: (() => boolean) | undefined;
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
/** The shortest lease a server may be given: below this a slow statement reads as a dead server. */
export const MIN_LEASE_TTL_MS = 3000;
const LEASE_NAME = "server";

export class StoreLease {
  /** This process, as the lease names it. */
  readonly holder = randomBytes(9).toString("base64url");
  /** The lease's name: with `holder`, what a write is checked against (postgresStore.ts, `fence`). */
  readonly name: string;
  private readonly ttlMs: number;
  private readonly renewMs: number;
  /** This process's own clock: what `validUntil` and the waits are counted on. */
  private readonly local: () => number;
  /** How far the database's clock is ahead of this process's, as last measured. */
  private offset = 0;
  /** Whether the database can be asked the time at all. */
  private readonly measured: boolean;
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
    this.renewMs = Math.max(
      250,
      Math.min(opts.renewMs ?? this.ttlMs / 3, Math.max(250, this.ttlMs / 2)),
    );
    this.local = opts.now ?? (() => Date.now());
    this.measured = typeof host.clock === "function";
    this.log = opts.log ?? (() => {});
    this.generation = opts.generation?.trim() || null;
    this.onError = opts.onError ?? null;
  }

  /** The time on the database's clock, as far as this process knows it. */
  private now(): number {
    return this.local() + this.offset;
  }

  /**
   * Measure how far this process's clock is from the database's. The answer is placed in the
   * middle of the round trip; a database that cannot say the time leaves the last measure.
   */
  private async measure(): Promise<void> {
    if (!this.measured || !this.host.clock) return;
    try {
      const before = this.local();
      const theirs = await this.host.clock();
      const after = this.local();
      if (Number.isFinite(theirs)) this.offset = Math.round(theirs - (before + after) / 2);
    } catch {
      // Kept as it was: a renewal that cannot reach the database says so itself.
    }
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
    await lease.measure();
    const deadline = lease.local() + (opts.waitMs ?? lease.ttlMs + 3000);
    let seen: LeaseState | null = null;
    let renewals = 0;
    let waiting = false;
    let away = 0;
    for (;;) {
      const mine = lease.local();
      const at = lease.now();
      let state: LeaseState;
      try {
        state = await host.tryLease(lease.name, lease.holder, lease.ttlMs, at);
        away = 0;
      } catch (err) {
        // A standby outlives a database that is away for a while; anyone else is told.
        if (!opts.patient || opts.cancelled?.()) throw err;
        if (away++ % 30 === 0)
          lease.log(
            `store: the database did not answer while waiting for the store: ${err instanceof Error ? err.message : String(err)}`,
          );
        await sleep(1000);
        await lease.measure();
        continue;
      }
      if (state.held) {
        lease.validUntil = mine + lease.ttlMs;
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
      if (opts.patient) {
        if (opts.cancelled?.()) throw new StoreBusyError(state.holder, state.until);
        if (alive && !waiting) {
          waiting = true;
          opts.onWaiting?.(state.holder);
        }
      } else if (alive || lease.local() >= deadline) {
        throw new StoreBusyError(state.holder, state.until);
      }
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
    if (this.local() < this.validUntil - this.ttlMs / 3) return Promise.resolve(true);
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
    this.timer = setInterval(() => void this.tick(), this.renewMs);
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
    if (this.yielding) return Promise.resolve(this.local() < this.validUntil);
    if (this.renewing) return this.renewing;
    let mineAt = this.local();
    this.renewing = this.measure()
      .then(() => {
        mineAt = this.local();
        return this.host.renewLease(this.name, this.holder, this.ttlMs, this.now());
      })
      .then((mine) => {
        if (mine) this.validUntil = mineAt + this.ttlMs;
        else this.lose();
        return mine;
      })
      .catch((err: unknown) => {
        // The database did not answer: the lease is ours until it runs out, not after.
        this.log(`store: lease not renewed: ${err instanceof Error ? err.message : String(err)}`);
        this.onError?.(err);
        return this.local() < this.validUntil;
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
