/**
 * A company's structure in the client: teams and their leads, limits per team and project
 * with their estimated cost, the legal hold, and what keeps a workspace manageable when its
 * people change. The shapes are the server's (packages/server/src/teamsApi.ts, governance.ts,
 * auditApi.ts); the small pure parts the cards share are at the end.
 */
import { compactTokens } from "@henosis/kernel";
import { getJson, sendJson } from "./api.js";

export type TeamRole = "member" | "lead" | "manager";

export interface PersonPlace {
  id: string;
  name: string;
  email: string | null;
  role: "admin" | "member";
  teams: { teamId: string; role: TeamRole }[];
}

export interface TeamSummary {
  id: string;
  name: string;
  members: number;
  leads: { id: string; name: string }[];
}

export interface PeoplePage {
  people: PersonPlace[];
  total: number;
  offset: number;
  next: number | null;
  teams: TeamSummary[];
  /** Whether any team here has members yet. */
  placing: boolean;
  canManage: boolean;
  /** The teams the reader leads. */
  leads: string[];
  members: number;
  admins: number;
  suggestSecondAdmin: boolean;
}

export interface Orphan {
  sessionId: string;
  projectId: string;
  projectName: string;
  ownerId: string;
  ownerName: string;
  shared: number;
  at: number;
}

export interface Cap {
  day: number | null;
  month: number | null;
}

export interface CostedUse {
  limit: number | null;
  used: number;
  /** Estimated US dollars at list price; null when none of it has a known price. */
  cost: number | null;
}

export interface Costed {
  day: CostedUse;
  month: CostedUse;
}

/** The spend view, with the parts this file's cards read. */
export interface ScopedSpend {
  policy: { teams: Record<string, Cap>; projects: Record<string, Cap>; workspace: Cap };
  canManage: boolean;
  day: string;
  month: string;
  workspace: Costed;
  mine: Costed;
  teams: ({ id: string; name: string } & Costed)[];
  projects: ({ id: string; name: string; teamId: string } & Costed)[];
  estimate: { rate: number | null; asOf: string | null; priced: number; unpriced: number };
  unset: boolean;
  suggested: { workspaceMonth: number; cost: number | null } | null;
}

export interface HoldMark {
  by: string;
  byName: string;
  at: number;
  reason: string;
}

export interface HoldView {
  workspace: HoldMark | null;
  projects: { id: string; name: string; hold: HoldMark }[];
  canManage: boolean;
  sessions: number;
}

const enc = encodeURIComponent;
const ws = (userId: string, org: string, rest: string, query = "") =>
  `/api/workspaces/${enc(org)}${rest}?user=${enc(userId)}${query ? `&${query}` : ""}`;
const gov = (userId: string, org: string, rest: string) =>
  `/api/governance/${enc(org)}${rest}?user=${enc(userId)}`;

export const PEOPLE_PER_PAGE = 25;

export const orgApi = {
  people: (
    userId: string,
    org: string,
    q: { text?: string; team?: string; offset?: number; limit?: number } = {},
  ) => {
    const p = new URLSearchParams();
    if (q.text?.trim()) p.set("q", q.text.trim());
    if (q.team) p.set("team", q.team);
    p.set("limit", String(q.limit ?? PEOPLE_PER_PAGE));
    if (q.offset) p.set("offset", String(q.offset));
    return getJson<PeoplePage>(ws(userId, org, "/people", p.toString()));
  },
  place: (userId: string, org: string, team: string, person: string, role: "member" | "lead") =>
    sendJson<{ person: PersonPlace | null; placing: boolean }>(
      "PUT",
      ws(userId, org, `/teams/${enc(team)}/members/${enc(person)}`),
      { role },
    ),
  unplace: (userId: string, org: string, team: string, person: string) =>
    sendJson<{ person: PersonPlace | null; placing: boolean }>(
      "DELETE",
      ws(userId, org, `/teams/${enc(team)}/members/${enc(person)}`),
    ),
  orphans: (userId: string, org: string) =>
    getJson<{ orphans: Orphan[] }>(ws(userId, org, "/orphans")),
  takeOver: (userId: string, org: string, sessionId: string) =>
    sendJson<{ taken: { sessionId: string; projectId: string }; orphans: Orphan[] }>(
      "POST",
      ws(userId, org, `/orphans/${enc(sessionId)}/take`),
      {},
    ),
  // The cards that read this draw teams and projects: one row of the people is asked for.
  spend: (userId: string, org: string) =>
    getJson<{ spend: ScopedSpend }>(`${gov(userId, org, "/spend")}&limit=1`),
  setSpend: (
    userId: string,
    org: string,
    body: { teams?: Record<string, Cap>; projects?: Record<string, Cap>; workspace?: Cap },
  ) => sendJson<{ spend: ScopedSpend }>("PUT", gov(userId, org, "/spend"), body),
  hold: (userId: string, org: string) => getJson<{ hold: HoldView }>(gov(userId, org, "/hold")),
  setHold: (
    userId: string,
    org: string,
    body: { project?: string | null; on: boolean; reason?: string },
  ) => sendJson<{ hold: HoldView }>("PUT", gov(userId, org, "/hold"), body),
};

// ---- small pure parts ----------------------------------------------------------------------

/** "$12.40", "$1,250", "under $0.01": an estimate as the page says it. */
export function usd(n: number): string {
  if (n > 0 && n < 0.01) return "under $0.01";
  const whole = n >= 100;
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })}`;
}

/** What a number of tokens would cost at this month's blended rate; null when no rate is known. */
export function costAt(tokens: number, rate: number | null): number | null {
  return rate === null ? null : (tokens * rate) / 1_000_000;
}

/** "2.4k of 2k", "4.8k": what a scope used against its limit, as a row says it. */
export function usedOf(use: CostedUse): string {
  return use.limit === null
    ? compactTokens(use.used)
    : `${compactTokens(use.used)} of ${compactTokens(use.limit)}`;
}

/** Where a use stands against its limit: none set, under, near (80 % and up) or at it. */
export function toneOf(use: CostedUse): "none" | "ok" | "near" | "over" {
  if (use.limit === null) return "none";
  if (use.used >= use.limit) return "over";
  return use.used >= use.limit * 0.8 ? "near" : "ok";
}

/** The people on a page as "1 to 25 of 250". */
export function rangeOf(page: Pick<PeoplePage, "offset" | "total" | "people">): {
  from: number;
  to: number;
  total: number;
} {
  return {
    from: page.people.length ? page.offset + 1 : 0,
    to: page.offset + page.people.length,
    total: page.total,
  };
}

/** A day as "30 Nov 2026", in the reader's own words for months. */
export function dayText(at: number): string {
  return new Date(at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}
