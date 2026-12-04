/**
 * Directory sync and the sealing key in the client: what Settings, Workspace reads and writes
 * (packages/server/src/scimApi.ts, sealing.ts). The shapes are the server's; the small pure
 * parts the cards share are at the end.
 */
import { useEffect, useState } from "react";
import { getJson, sendJson } from "./api.js";

/** What being in a directory group means here. */
export type GroupMap =
  | { kind: "team"; teamId: string }
  | { kind: "leads"; teamId: string }
  | { kind: "admins" };

export interface DirectoryToken {
  id: string;
  label: string;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface DirectoryCounts {
  users: number;
  members: number;
  waiting: number;
  inactive: number;
  groups: number;
}

export interface DirectoryView {
  /** False on a server nobody signs in to: directory sync has nobody to place. */
  available: boolean;
  /** The path of the SCIM base URL on the server. */
  endpoint: string;
  canManage: boolean;
  /** `externalId`: people are listed before they sign in, by the directory's externalId. */
  ids: "signin" | "externalId";
  canListEarly: boolean;
  adminsMapped: boolean;
  tokens: DirectoryToken[];
  counts: DirectoryCounts;
}

export interface DirectoryGroup {
  id: string;
  displayName: string;
  members: number;
  map: GroupMap;
}

export type DirectoryPersonState = "member" | "waiting" | "inactive" | "left";

export interface DirectoryPerson {
  id: string;
  name: string;
  userName: string;
  state: DirectoryPersonState;
}

interface Paged {
  total: number;
  matched: number;
  offset: number;
  next: number | null;
}

/** What the directory holds of one person of the workspace: what cannot be changed by hand. */
export interface ManagedMark {
  remove: boolean;
  role: boolean;
  /** The teams that come from directory groups: their places are the directory's. */
  teams: string[];
}

export interface SealingView {
  configured: boolean;
  source: "env" | "file" | "command" | "local" | "none";
  previous: boolean;
  counts: { current: number; previous: number; unreadable: number };
  last: { at: number; rotated: number } | null;
}

const enc = encodeURIComponent;
const path = (userId: string, org: string, rest = "", query = "") =>
  `/api/workspaces/${enc(org)}/scim${rest}?user=${enc(userId)}${query ? `&${query}` : ""}`;

const pageQuery = (q: { q?: string; offset?: number; limit?: number; state?: string }) => {
  const p = new URLSearchParams();
  if (q.q?.trim()) p.set("q", q.q.trim());
  if (q.state) p.set("state", q.state);
  if (q.limit) p.set("limit", String(q.limit));
  if (q.offset) p.set("offset", String(q.offset));
  return p.toString();
};

export const directoryApi = {
  view: (userId: string, org: string) => getJson<{ directory: DirectoryView }>(path(userId, org)),
  setIds: (userId: string, org: string, ids: "signin" | "externalId") =>
    sendJson<{ directory: DirectoryView }>("PUT", path(userId, org), { ids }),
  createToken: (userId: string, org: string, label: string) =>
    sendJson<{ token: string; made: string; directory: DirectoryView }>(
      "POST",
      path(userId, org, "/tokens"),
      { label },
    ),
  revokeToken: (userId: string, org: string, id: string) =>
    sendJson<{ directory: DirectoryView }>("DELETE", path(userId, org, `/tokens/${enc(id)}`)),
  groups: (userId: string, org: string, q: { q?: string; offset?: number; limit?: number }) =>
    getJson<{ groups: DirectoryGroup[]; teams: { id: string; name: string }[] } & Paged>(
      path(userId, org, "/groups", pageQuery(q)),
    ),
  mapGroup: (userId: string, org: string, id: string, map: GroupMap) =>
    sendJson<{ group: DirectoryGroup; directory: DirectoryView }>(
      "PUT",
      path(userId, org, `/groups/${enc(id)}`),
      { map },
    ),
  people: (
    userId: string,
    org: string,
    q: { q?: string; offset?: number; limit?: number; state?: DirectoryPersonState },
  ) => getJson<{ people: DirectoryPerson[] } & Paged>(path(userId, org, "/people", pageQuery(q))),
  managed: (userId: string, org: string, ids: string[]) =>
    getJson<{ managed: Record<string, ManagedMark> }>(
      path(userId, org, "/managed", `ids=${ids.map(enc).join(",")}`),
    ),
  sealing: (userId: string, org: string) =>
    getJson<{ sealing: SealingView }>(`/api/workspaces/${enc(org)}/sealing?user=${enc(userId)}`),
};

/**
 * Which of the people on screen the directory manages. Asked once per page of people; a
 * workspace with no directory answers nobody, and a failure is nobody too (the server still
 * refuses the change with a sentence).
 */
export function useManaged(
  userId: string,
  org: string,
  ids: readonly string[],
): Record<string, ManagedMark> {
  const [marks, setMarks] = useState<Record<string, ManagedMark>>({});
  const key = ids.join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the ids
  useEffect(() => {
    if (ids.length === 0) {
      setMarks({});
      return;
    }
    let alive = true;
    directoryApi
      .managed(userId, org, [...ids])
      .then((res) => alive && setMarks(res.managed))
      .catch(() => alive && setMarks({}));
    return () => {
      alive = false;
    };
  }, [userId, org, key]);
  return marks;
}

// ---- pure parts ------------------------------------------------------------------------------

/**
 * The address an identity provider is given: where the API is served, then the SCIM path.
 * `api` is the server's own address where the app knows one (the desktop shell); in a browser
 * it is empty and the API is where the page is.
 */
export function scimBaseUrl(endpoint: string, origin: string, api = ""): string {
  const base = (api || origin).replace(/\/+$/, "");
  return `${base}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
}

/** The tokens that still work, newest first; the revoked ones are the audit trail's to show. */
export function liveTokens(tokens: readonly DirectoryToken[]): DirectoryToken[] {
  return tokens.filter((t) => !t.revokedAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
