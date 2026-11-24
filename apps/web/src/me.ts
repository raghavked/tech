/**
 * What the server says of the person (GET /api/me): who they are and the projects they are in.
 * Fetched once and shared by the page, the rail and the palette. It belongs to one person: the
 * answer for whoever was signed in before is never handed to the next person, and signing out
 * drops it. `reloadMe()` reads it again and resolves once the fresh answer is in, so a page
 * that just made or joined a workspace can wait for it before it goes anywhere; while that
 * read is under way `stale` is true and the page decides nothing from the old answer.
 */
import { useEffect, useSyncExternalStore } from "react";
import { api, type Me } from "./api.js";

export interface MeState {
  userId: string | null;
  data: Me | null;
  error: string | null;
  loading: boolean;
  /** A reload was asked for and has not answered yet: `data` is from before the change. */
  stale: boolean;
}

const EMPTY: MeState = { userId: null, data: null, error: null, loading: false, stale: false };

let state: MeState = EMPTY;
let request = 0;
const listeners = new Set<() => void>();

function set(next: MeState): void {
  state = next;
  for (const fn of listeners) fn();
}

/** What one answer (or refusal) makes of the state; pure, so the rules can be tested. */
export function settleMe(
  before: MeState,
  userId: string,
  answer: { data: Me } | { error: string },
): MeState {
  if ("data" in answer)
    return { userId, data: answer.data, error: null, loading: false, stale: false };
  return {
    userId,
    data: before.userId === userId ? before.data : null,
    error: answer.error,
    loading: false,
    stale: false,
  };
}

/** The state while a read for `userId` is under way: another person's answer is dropped at once. */
export function loadingMe(before: MeState, userId: string, reload: boolean): MeState {
  const same = before.userId === userId;
  return {
    userId,
    data: same ? before.data : null,
    error: same ? before.error : null,
    loading: true,
    stale: same && reload && before.data !== null,
  };
}

function load(userId: string, reload = false): Promise<void> {
  const mine = ++request;
  set(loadingMe(state, userId, reload));
  return api
    .me(userId)
    .then((data) => {
      if (mine === request) set(settleMe(state, userId, { data }));
    })
    .catch((e: unknown) => {
      if (mine === request)
        set(settleMe(state, userId, { error: e instanceof Error ? e.message : String(e) }));
    });
}

/** Read /api/me again; resolves when the answer is in (or the read failed). */
export function reloadMe(): Promise<void> {
  return state.userId ? load(state.userId, true) : Promise.resolve();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const read = () => state;

export function useMe(userId: string | null): MeState {
  const s = useSyncExternalStore(subscribe, read, read);
  useEffect(() => {
    if (!userId) {
      // Signed out: nothing of the last person stays in memory.
      if (state.userId !== null) {
        request += 1;
        set(EMPTY);
      }
      return;
    }
    if (state.userId !== userId) void load(userId);
  }, [userId]);
  if (!userId) return EMPTY;
  return s.userId === userId ? s : { ...EMPTY, userId, loading: true };
}
