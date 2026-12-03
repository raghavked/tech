/**
 * Lists by page. A list that can grow without bound is never drawn whole and never fetched
 * whole: the page shows the latest and what is live, and an "older" control fetches the page
 * before it. What is already on screen stays where it is when more arrives, since older rows
 * are added below it.
 *
 *   useSessionPages  a project's sessions: the live ones and the newest page, then older pages
 *   useWindow        how many rows of a list already in hand are drawn, a page at a time
 *   useThrottled     a value that changes at most once in a while (a ledger's seq as a fetch key)
 *   pageOf, matchName, takeMatches   the pure parts, tested in paged.test.ts
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type SessionPage, type SessionRow, statusOf } from "./api.js";

/** Rows of one page of a board. */
export const SESSION_PAGE = 30;
/** The most live sessions a board asks for beside its newest page. */
export const LIVE_PAGE = 100;

/** `value`, but a burst of changes is seen as its last one, at most once every `ms`. */
export function useThrottled<T>(value: T, ms: number): T {
  const [seen, setSeen] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    const wait = Math.max(0, last.current + ms - Date.now());
    const t = setTimeout(() => {
      last.current = Date.now();
      setSeen(value);
    }, wait);
    return () => clearTimeout(t);
  }, [value, ms]);
  return seen;
}

/** Every row the pages hold, each once, newest first. A newer read of a row replaces an older. */
export function mergeRows(...lists: readonly SessionRow[][]): SessionRow[] {
  const byId = new Map<string, SessionRow>();
  for (const list of lists) for (const r of list) byId.set(r.sessionId, r);
  return [...byId.values()].sort((a, b) => b.registeredSeq - a.registeredSeq);
}

export interface SessionPages {
  /** The live sessions and the pages read so far, newest first. */
  rows: SessionRow[];
  /** The server's counts for the whole project; null until the first answer. */
  total: number | null;
  open: number | null;
  live: number | null;
  /** Sessions not yet on the page. */
  left: number;
  loading: boolean;
  loadingOlder: boolean;
  error: string | null;
  status: number | null;
  /** Fetch the page before the oldest one held. */
  older: () => void;
  reload: () => void;
}

/**
 * A project's sessions as a board reads them: one read of the newest page and one of the live
 * sessions, again whenever `key` changes; older pages only when asked for, and kept.
 */
export function useSessionPages(projectId: string, key: string | number): SessionPages {
  const [head, setHead] = useState<SessionPage | null>(null);
  const [liveRows, setLiveRows] = useState<SessionRow[]>([]);
  const [olderRows, setOlderRows] = useState<SessionRow[]>([]);
  const [cursor, setCursor] = useState<number | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` and `tick` name the read
  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      api.sessionsPage(projectId, { limit: SESSION_PAGE }),
      api.sessionsPage(projectId, { limit: LIVE_PAGE, live: true }),
    ])
      .then(([page, live]) => {
        if (!alive) return;
        setHead(page);
        setLiveRows(live.rows);
        // The first answer says where the older pages begin; later ones do not move the place
        // the person has already paged back to.
        setCursor((c) => (c === undefined ? page.prev : c));
        setError(null);
        setStatus(null);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatus(statusOf(e));
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [projectId, key, tick]);
  const busy = useRef(false);
  const older = useCallback(() => {
    if (busy.current || cursor === null || cursor === undefined) return;
    busy.current = true;
    setLoadingOlder(true);
    api
      .sessionsPage(projectId, { limit: SESSION_PAGE, before: cursor })
      .then((page) => {
        setOlderRows((rows) => [...rows, ...page.rows]);
        setCursor(page.prev);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        busy.current = false;
        setLoadingOlder(false);
      });
  }, [projectId, cursor]);
  const rows = useMemo(
    () => mergeRows(olderRows, liveRows, head?.rows ?? []),
    [olderRows, liveRows, head],
  );
  const total = head?.total ?? null;
  return {
    rows,
    total,
    open: head?.open ?? null,
    live: head?.live ?? null,
    left: cursor === null ? 0 : Math.max(0, (total ?? 0) - rows.length),
    loading,
    loadingOlder,
    error,
    status,
    older,
    reload: useCallback(() => setTick((t) => t + 1), []),
  };
}

/** A window on a list already in hand: `shown` rows of it, `more()` for the next page. */
export function useWindow(
  total: number,
  page: number,
  resetKey: string | number = "",
): { shown: number; left: number; more: () => void } {
  const [n, setN] = useState(page);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new list (a filter, a scope) starts at its first page
  useEffect(() => setN(page), [resetKey, page]);
  const shown = Math.min(n, total);
  return { shown, left: total - shown, more: useCallback(() => setN((v) => v + page), [page]) };
}

// ---- the pure parts ------------------------------------------------------------------------

/** One page of a list: its rows, where it sits, and whether a page lies either side of it. */
export function pageOf<T>(
  rows: readonly T[],
  page: number,
  size: number,
): { rows: T[]; page: number; pages: number; from: number; to: number; total: number } {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const at = Math.max(0, Math.min(pages - 1, page));
  const start = at * size;
  const slice = rows.slice(start, start + size);
  return {
    rows: slice,
    page: at,
    pages,
    from: total ? start + 1 : 0,
    to: start + slice.length,
    total,
  };
}

/** Does any of the fields hold every word of the query? Case and accents of case aside. */
export function matchName(q: string, ...fields: (string | null | undefined)[]): boolean {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = fields
    .filter((f): f is string => Boolean(f))
    .join("\n")
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}

/**
 * A typeahead over a long list: the first `limit` rows that match, names that begin with the
 * query first, and how many more match. With no query it is the first `limit` rows as given.
 */
export function takeMatches<T>(
  rows: readonly T[],
  q: string,
  fields: (row: T) => (string | null | undefined)[],
  limit: number,
): { rows: T[]; more: number; total: number } {
  const needle = q.trim().toLowerCase();
  if (!needle)
    return {
      rows: rows.slice(0, limit),
      more: Math.max(0, rows.length - limit),
      total: rows.length,
    };
  const starts: T[] = [];
  const holds: T[] = [];
  for (const r of rows) {
    const fs = fields(r);
    if (!matchName(needle, ...fs)) continue;
    if ((fs[0] ?? "").toLowerCase().startsWith(needle)) starts.push(r);
    else holds.push(r);
  }
  const all = [...starts, ...holds];
  return { rows: all.slice(0, limit), more: Math.max(0, all.length - limit), total: all.length };
}
