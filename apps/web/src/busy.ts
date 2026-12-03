/**
 * "The server is busy": the server answers 503 with `Retry-After` and a JSON body while it
 * loads (`{ ok: false, loading: true }`) or while its database is away
 * (`{ ok: false, database: "away" }`). That is not an error of the page's and not an empty
 * list: the app says so in one plain line with when it will try again, and tries by itself.
 *
 * A read (`fetchRead`) waits out the time the server named and asks again, for as long as the
 * server keeps saying it is busy, so a page that was loading keeps loading and then fills. A
 * write is never sent twice: it fails with the same plain sentence, and the line stays up
 * until a read is answered.
 *
 * The store is module state read with `useBusy`; the line itself is BusyLine.tsx.
 */
import { useSyncExternalStore } from "react";
import { copy } from "./copy.js";

export type BusyKind = "loading" | "database" | "busy";

export interface BusyState {
  kind: BusyKind;
  /** When the next read goes out (ms since the epoch). */
  retryAt: number;
}

/** The shortest and the longest wait between two tries, whatever the server names. */
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 30_000;
/** With no `Retry-After` at all. */
const DEFAULT_WAIT_MS = 2_000;
/** A read gives up after this many busy answers in a row (about ten minutes at the longest wait). */
const MAX_TRIES = 120;

let state: BusyState | null = null;
const listeners = new Set<() => void>();

function set(next: BusyState | null): void {
  if (state === next) return;
  if (state && next && state.kind === next.kind && state.retryAt === next.retryAt) return;
  state = next;
  for (const fn of listeners) fn();
}

/** How long a 503 asks us to wait, from its `Retry-After` (seconds, or a date). */
export function waitOf(retryAfter: string | null, now = Date.now()): number {
  if (!retryAfter) return DEFAULT_WAIT_MS;
  const secs = Number(retryAfter);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(retryAfter) - now;
  if (!Number.isFinite(ms)) return DEFAULT_WAIT_MS;
  return Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, Math.round(ms)));
}

/** Which kind of busy a 503's body names. */
export function kindOf(body: unknown): BusyKind {
  const b = (body ?? {}) as { loading?: unknown; database?: unknown };
  if (b.loading === true) return "loading";
  if (b.database === "away") return "database";
  return "busy";
}

/** The one line: what is going on and when the app tries again. */
export function busyLine(s: BusyState, now = Date.now()): string {
  const secs = Math.max(0, Math.ceil((s.retryAt - now) / 1000));
  return `${copy.scale.busy[s.kind]} ${secs <= 0 ? copy.scale.busy.tryingNow : copy.scale.busy.tryingIn(secs)}`;
}

/**
 * Note a 503: the line goes up. Returns how long to wait before the next try. A caller that
 * has already read the body hands it over; a body can be read only once.
 */
export async function noteBusy(res: Response, parsed?: unknown): Promise<number> {
  const body =
    parsed !== undefined
      ? parsed
      : await res
          .clone()
          .json()
          .catch(() => null);
  const wait = waitOf(res.headers.get("retry-after"));
  set({ kind: kindOf(body), retryAt: Date.now() + wait });
  return wait;
}

/** The server answered something other than "busy": the line comes down. */
export function noteAnswered(): void {
  if (state) set(null);
}

/** What a write that met a busy server fails with: the sentence, never "503 Service Unavailable". */
export function busyRefusal(body: unknown): string {
  return copy.scale.busy.write(copy.scale.busy[kindOf(body)]);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * `fetch` for a read: a 503 is waited out and asked again, so the caller sees only the answer
 * that follows it. Anything else (success, 404, a network failure) passes straight through.
 */
export async function fetchRead(input: string, init?: RequestInit): Promise<Response> {
  for (let tries = 0; ; tries++) {
    const res = await fetch(input, init);
    if (res.status !== 503) {
      noteAnswered();
      return res;
    }
    if (tries >= MAX_TRIES) return res;
    await sleep(await noteBusy(res));
  }
}

export function useBusy(): BusyState | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
    () => null,
  );
}

/** What the line would say now, for code outside a component (and for tests). */
export function busyState(): BusyState | null {
  return state;
}

/** Test seam. */
export function resetBusy(): void {
  state = null;
}
