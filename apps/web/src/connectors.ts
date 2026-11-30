/**
 * A workspace's connectors in the client (docs/24_connectors.md): the shapes the server
 * answers (packages/server/src/connectorsApi.ts), the calls, and one shared read per
 * workspace, so the workspace's card and the person's own list draw from the same answer.
 */
import { useEffect, useSyncExternalStore } from "react";
import { getJson, sendJson } from "./api.js";

export type ConnectorScope = "workspace" | "personal";
export type ConnectorStatus = "ok" | "failing" | "refused" | "unchecked";

export interface ConnectorTool {
  /** The tool's own name on the connector's server. */
  name: string;
  /** The name the agent calls it by. */
  callName: string;
  description: string;
  readOnly: boolean;
  on: boolean;
}

export interface ConnectorView {
  id: string;
  name: string;
  /** "Ana's Mailbox" for a personal one; the name for a workspace one. */
  label: string;
  slug: string;
  /** The full address for whoever manages it; empty for everyone else. */
  url: string;
  host: string;
  scope: ConnectorScope;
  owner: string | null;
  ownerName: string | null;
  sharedWith: { id: string; name: string }[];
  /** The header the token goes in and its last four characters; never the token. */
  auth: { header: string; last4: string } | null;
  addedBy: string;
  addedByName: string;
  addedAt: string;
  status: ConnectorStatus;
  statusNote: string;
  checkedAt: string | null;
  tools: ConnectorTool[];
  mine: boolean;
  canManage: boolean;
}

export interface ConnectorsListing {
  connectors: ConnectorView[];
  /** The person is an admin of the workspace. */
  canManage: boolean;
  /** Whether a token can be kept on this server. */
  configured: boolean;
  strict: boolean;
  people: { id: string; name: string }[];
  max: number;
}

/** What a session uses right now, for its Details. */
export interface SessionConnectors {
  inUse: {
    id: string;
    label: string;
    scope: ConnectorScope;
    tools: number;
    status: ConnectorStatus;
  }[];
  aside: {
    id: string;
    label: string;
    scope: ConnectorScope;
    tools: number;
    status: ConnectorStatus;
    because: string[];
    reason: string;
  }[];
}

const path = (userId: string, org: string, rest = "") =>
  `/api/workspaces/${encodeURIComponent(org)}/connectors${rest}?user=${encodeURIComponent(userId)}`;

export interface AddConnector {
  name: string;
  url: string;
  token?: string;
  scope: ConnectorScope;
  /** The name of the person adding it, for "Ana's Mailbox" where the server knows only an id. */
  by?: string;
}

export const connectorsApi = {
  read: (userId: string, org: string) => getJson<ConnectorsListing>(path(userId, org)),
  add: (userId: string, org: string, body: AddConnector) =>
    sendJson<ConnectorsListing & { connector: ConnectorView; allowed: string | null }>(
      "POST",
      path(userId, org),
      body,
    ),
  check: (userId: string, org: string, id: string) =>
    sendJson<ConnectorsListing & { connector: ConnectorView }>(
      "POST",
      path(userId, org, `/${encodeURIComponent(id)}/check`),
      {},
    ),
  change: (
    userId: string,
    org: string,
    id: string,
    body: { tools?: Record<string, boolean>; sharedWith?: string[] },
  ) => sendJson<ConnectorsListing>("PUT", path(userId, org, `/${encodeURIComponent(id)}`), body),
  remove: (userId: string, org: string, id: string) =>
    sendJson<ConnectorsListing>("DELETE", path(userId, org, `/${encodeURIComponent(id)}`)),
  session: (userId: string, projectId: string, sessionId: string) =>
    getJson<SessionConnectors>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/connectors?user=${encodeURIComponent(userId)}`,
    ),
};

/** The connectors a card lists: the workspace's, or the person's own and the ones shared with them. */
export function connectorsOf(
  listing: ConnectorsListing | null,
  scope: ConnectorScope,
  userId: string,
): ConnectorView[] {
  const all = listing?.connectors ?? [];
  if (scope === "workspace") return all.filter((c) => c.scope === "workspace");
  return all.filter(
    (c) =>
      c.scope === "personal" && (c.owner === userId || c.sharedWith.some((p) => p.id === userId)),
  );
}

/** The personal connectors of other people an admin can see exist (and remove), not use. */
export function othersPersonal(listing: ConnectorsListing | null, userId: string): ConnectorView[] {
  return (listing?.connectors ?? []).filter(
    (c) =>
      c.scope === "personal" && c.owner !== userId && !c.sharedWith.some((p) => p.id === userId),
  );
}

// ---- one read per workspace, shared ------------------------------------------------------

interface Entry {
  data: ConnectorsListing | null;
  error: string | null;
  loading: boolean;
}

const EMPTY: Entry = { data: null, error: null, loading: true };
const cache = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;

const keyOf = (userId: string, org: string) => `${userId}\n${org}`;

function put(key: string, entry: Entry): void {
  cache.set(key, entry);
  version += 1;
  for (const fn of listeners) fn();
}

/** Read a workspace's connectors again. */
export function reloadConnectors(userId: string, org: string): void {
  const key = keyOf(userId, org);
  put(key, { ...(cache.get(key) ?? EMPTY), loading: true });
  connectorsApi
    .read(userId, org)
    .then((data) => put(key, { data, error: null, loading: false }))
    .catch((e: unknown) =>
      put(key, { data: null, error: e instanceof Error ? e.message : String(e), loading: false }),
    );
}

/** Put the answer a change returned straight into the shared read. */
export function setConnectors(userId: string, org: string, data: ConnectorsListing): void {
  put(keyOf(userId, org), { data, error: null, loading: false });
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** A workspace's connectors as the person may know of them; read when a card first shows them. */
export function useConnectors(userId: string, org: string): Entry {
  useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
  const key = keyOf(userId, org);
  useEffect(() => {
    if (!cache.has(keyOf(userId, org))) reloadConnectors(userId, org);
  }, [userId, org]);
  return cache.get(key) ?? EMPTY;
}
