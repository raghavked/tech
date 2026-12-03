/**
 * The memory feed by page. A workspace's memory can hold thousands of entries; the page that
 * shows it reads the latest and asks for older ones when told to.
 *
 * The first read is the latest `MEMORY_PAGE` entries of the whole workspace. When that is all
 * of them (a small team), the page works on it exactly as it always did: scope, search and
 * counts are computed here. When it is not, the feed is a window: the scope and the search go
 * to the server (`?team`, `?project`, `?q`), the counts are the server's (`stats`, `total`),
 * and `older()` fetches the page before the oldest entry held.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type MemoryFeed, type MemoryQuery, statusOf } from "./api.js";

/** Entries in one read of the feed. */
export const MEMORY_PAGE = 100;

export interface PagedMemory {
  data: MemoryFeed | null;
  loading: boolean;
  error: string | null;
  status: number | null;
  /** The workspace's memory does not fit one page: what is held is a window on it. */
  windowed: boolean;
  /** Entries that match on the server, and how many of them are not held yet. */
  total: number;
  left: number;
  loadingOlder: boolean;
  older: () => void;
  reload: () => void;
}

/** Two reads of a feed as one: entries and conflicts each once, the newer read's figures kept. */
export function mergeFeeds(newer: MemoryFeed, older: MemoryFeed): MemoryFeed {
  const seen = new Set(newer.entries.map((e) => e.id));
  const known = new Set(newer.conflicts.map((c) => c.id));
  return {
    ...newer,
    entries: [...older.entries.filter((e) => !seen.has(e.id)), ...newer.entries],
    conflicts: [...newer.conflicts, ...older.conflicts.filter((c) => !known.has(c.id))],
    prev: older.prev ?? null,
  };
}

export function useMemoryFeed(
  orgId: string,
  scope: { team: string | null; project: string | null },
  q: string,
): PagedMemory {
  const [base, setBase] = useState<MemoryFeed | null>(null);
  const [scoped, setScoped] = useState<MemoryFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  // The search goes to the server a beat after typing stops.
  const [needle, setNeedle] = useState(q.trim());
  useEffect(() => {
    const t = setTimeout(() => setNeedle(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` asks for the read again
  useEffect(() => {
    let alive = true;
    setLoading(true);
    api
      .memory(orgId, { limit: MEMORY_PAGE })
      .then((feed) => {
        if (!alive) return;
        setBase(feed);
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
  }, [orgId, tick]);
  const windowed = base !== null && (base.total ?? base.entries.length) > base.entries.length;
  const filtered = Boolean(scope.team || scope.project || needle);
  const query: MemoryQuery = {
    ...(scope.project ? { project: scope.project } : scope.team ? { team: scope.team } : {}),
    ...(needle ? { q: needle } : {}),
    limit: MEMORY_PAGE,
  };
  const key = JSON.stringify(query);
  const baseSeq = base?.seq ?? -1;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` names the query; `baseSeq` is the feed it follows
  useEffect(() => {
    setScoped(null);
    if (!windowed || !filtered) return;
    let alive = true;
    api
      .memory(orgId, query)
      .then((feed) => alive && setScoped(feed))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [orgId, windowed, filtered, key, baseSeq]);
  // Older pages of the unfiltered window are kept beside the base read.
  const [olderBase, setOlderBase] = useState<MemoryFeed | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new workspace starts from its first page
  useEffect(() => setOlderBase(null), [orgId]);
  const held = !windowed
    ? base
    : filtered
      ? scoped
      : base && olderBase
        ? mergeFeeds(base, olderBase)
        : base;
  const busy = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` names the query
  const older = useCallback(() => {
    const prev = held?.prev;
    if (busy.current || !held || prev === null || prev === undefined) return;
    busy.current = true;
    setLoadingOlder(true);
    api
      .memory(orgId, { ...query, before: prev })
      .then((page) => {
        if (filtered) setScoped((cur) => (cur ? mergeFeeds(cur, page) : cur));
        else setOlderBase((cur) => (cur ? mergeFeeds(cur, page) : page));
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        busy.current = false;
        setLoadingOlder(false);
      });
  }, [orgId, held, filtered, key]);
  const total = held?.total ?? held?.entries.length ?? 0;
  return {
    data: held,
    loading: loading || (windowed && filtered && scoped === null && !error),
    error,
    status,
    windowed,
    total,
    left: windowed ? Math.max(0, total - (held?.entries.length ?? 0)) : 0,
    loadingOlder,
    older,
    reload: useCallback(() => setTick((t) => t + 1), []),
  };
}
