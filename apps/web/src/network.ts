/**
 * A workspace's network policy in the client: the shapes the server answers
 * (packages/server/src/networkApi.ts), the calls, and one shared read per workspace, so the
 * Settings card and every refused step in a session draw from the same answer.
 */
import { useEffect, useSyncExternalStore } from "react";
import { getJson, sendJson } from "./api.js";

export type EgressMode = "allowlist" | "open";
export type GuardMode = "rules" | "model";

export interface RefusedRow {
  id: string;
  host: string;
  code: string;
  reason: string;
  /** Whether allowing `host` would let the call through. */
  askable: boolean;
  projectId: string;
  sessionId: string;
  sessionTitle: string;
  who: string | null;
  whoName: string | null;
  at: string;
  count: number;
}

export interface AllowRequest {
  id: string;
  host: string;
  by: string;
  byName: string;
  projectId: string | null;
  sessionId: string | null;
  at: string;
}

export interface NetworkView {
  egress: { mode: EgressMode; hosts: string[] };
  /** The workspace set nothing of its own: this is what the server starts every workspace with. */
  inherited: boolean;
  guard: GuardMode;
  /** The model screen has a model to ask (the workspace's own key). */
  screenAvailable: boolean;
  /** A server of workspaces: inside addresses are refused whatever the list says. */
  strict: boolean;
  /** Whether agents may run code in the model provider's own sandbox. Absent on an older server. */
  providerCode?: boolean;
  /** Whether the model the workspace's sessions run on has such a sandbox. */
  providerCodeAvailable?: boolean;
  canManage: boolean;
  maxHosts: number;
  refused: RefusedRow[];
  requests: AllowRequest[];
}

const path = (userId: string, org: string, rest = "") =>
  `/api/workspaces/${encodeURIComponent(org)}/network${rest}?user=${encodeURIComponent(userId)}`;

type Answer = { network: NetworkView };

export const networkApi = {
  read: (userId: string, org: string) => getJson<Answer>(path(userId, org)),
  set: (
    userId: string,
    org: string,
    body: { mode?: EgressMode; guard?: GuardMode; providerCode?: boolean },
  ) => sendJson<Answer>("PUT", path(userId, org), body),
  allow: (userId: string, org: string, host: string) =>
    sendJson<Answer & { entry: string }>("POST", path(userId, org, "/hosts"), { host }),
  remove: (userId: string, org: string, entry: string) =>
    sendJson<Answer>("DELETE", path(userId, org, `/hosts/${encodeURIComponent(entry)}`)),
  dismiss: (userId: string, org: string, id: string) =>
    sendJson<Answer>("DELETE", path(userId, org, `/refused/${encodeURIComponent(id)}`)),
  /** Ask the workspace's admins to allow a host; `notified` is how many were told. */
  ask: (userId: string, org: string, body: { host: string; sessionId?: string; name?: string }) =>
    sendJson<{ request: AllowRequest; notified: number }>(
      "POST",
      path(userId, org, "/requests"),
      body,
    ),
};

// ---- one read per workspace, shared ------------------------------------------------------

interface Entry {
  data: NetworkView | null;
  error: string | null;
  loading: boolean;
  at: number;
}

const EMPTY: Entry = { data: null, error: null, loading: true, at: 0 };
const cache = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;
/** How old an answer may be before a view that mounts reads it again. */
const FRESH_MS = 4000;

const keyOf = (userId: string, org: string) => `${userId}\n${org}`;

function put(key: string, entry: Entry): void {
  cache.set(key, entry);
  version += 1;
  for (const fn of listeners) fn();
}

function load(userId: string, org: string): void {
  const key = keyOf(userId, org);
  const was = cache.get(key) ?? EMPTY;
  put(key, { ...was, loading: true });
  networkApi
    .read(userId, org)
    .then((res) => put(key, { data: res.network, error: null, loading: false, at: Date.now() }))
    .catch((e: unknown) =>
      put(key, {
        data: null,
        error: e instanceof Error ? e.message : String(e),
        loading: false,
        at: Date.now(),
      }),
    );
}

/** Read a workspace's network policy again (after a change, or when a refusal arrives). */
export function reloadNetwork(userId: string, org: string): void {
  load(userId, org);
}

/** Put an answer a write returned straight into the shared read. */
export function setNetwork(userId: string, org: string, data: NetworkView): void {
  put(keyOf(userId, org), { data, error: null, loading: false, at: Date.now() });
}

/** Coming back to the window reads again what a view is showing: a host may have been allowed meanwhile. */
function refreshStale(): void {
  for (const [key, entry] of cache) {
    if (entry.loading || Date.now() - entry.at <= FRESH_MS) continue;
    const [userId, org] = key.split("\n");
    if (userId && org) load(userId, org);
  }
}

const subscribe = (fn: () => void) => {
  if (listeners.size === 0 && typeof window !== "undefined")
    window.addEventListener("focus", refreshStale);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && typeof window !== "undefined")
      window.removeEventListener("focus", refreshStale);
  };
};

/**
 * The workspace's network policy; null `org` reads nothing. A view that mounts reads again
 * when the answer it would show is more than a moment old; `always` reads again on every
 * mount (the Settings card, which a notification may have just opened).
 */
export function useNetwork(userId: string | null, org: string | null, always = false): Entry {
  useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
  const key = userId && org ? keyOf(userId, org) : null;
  const entry = key ? (cache.get(key) ?? EMPTY) : EMPTY;
  useEffect(() => {
    if (!userId || !org) return;
    const now = cache.get(keyOf(userId, org));
    if (!now || (!now.loading && (always || Date.now() - now.at > FRESH_MS))) load(userId, org);
  }, [userId, org, always]);
  return entry;
}

/** Whether an entry of the allowed list covers a host an agent was refused (an exact match of the entry). */
export function isAllowed(view: NetworkView | null, entry: string): boolean {
  return Boolean(view?.egress.hosts.includes(entry));
}

/** `#/settings?workspace=<org>&allow=<host>`: the setting, with the host filled in. */
export function allowHref(org: string, host: string): string {
  return `#/settings?workspace=${encodeURIComponent(org)}&allow=${encodeURIComponent(host)}`;
}

const onHash = (fn: () => void) => {
  addEventListener("hashchange", fn);
  return () => removeEventListener("hashchange", fn);
};

/** The address after the `#`, live. */
export function useHash(): string {
  return useSyncExternalStore(
    onHash,
    () => location.hash,
    () => "",
  );
}

/** What a link into the setting asks for: the workspace and the host to fill in, or null. */
export function allowFromHash(hash: string): { workspace: string | null; host: string } | null {
  const at = hash.indexOf("?");
  if (at < 0 || !/^#?\/settings\b/.test(hash.slice(0, at))) return null;
  const params = new URLSearchParams(hash.slice(at + 1));
  const host = params.get("allow")?.trim();
  if (!host) return null;
  return { workspace: params.get("workspace"), host: host.slice(0, 260) };
}

/** A web address as a step names it: the host, and the path when it is short. */
export function webTarget(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname.length > 1 && u.pathname.length <= 40 ? `${u.host}${u.pathname}` : u.host;
  } catch {
    return url.slice(0, 60);
  }
}
