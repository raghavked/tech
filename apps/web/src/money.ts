/**
 * Spend limits typed as money in the client (packages/server/src/governance.ts): a limit in
 * US dollars per day or month, held against the estimated cost at list price. The shapes are
 * the server's; the small pure parts the card uses are at the end.
 */
import { getJson, sendJson } from "./api.js";
import { usd } from "./org.js";

export interface Cap {
  day: number | null;
  month: number | null;
}

/** What a scope has used and what it is held to, in tokens and by estimate in dollars. */
export interface MoneyUse {
  limit: number | null;
  used: number;
  cost: number | null;
  /** The limit in estimated US dollars, where one is set. */
  limitUsd?: number;
}

interface Periods {
  day: MoneyUse;
  month: MoneyUse;
}

export interface MoneyCaps {
  workspace: Cap;
  person: Cap;
  people: Record<string, Cap>;
  providers: Record<string, Cap>;
  teams: Record<string, Cap>;
  projects: Record<string, Cap>;
}

/** The spend view, with the parts the money card reads. */
export interface MoneySpend {
  policy: { money?: MoneyCaps; tokensToo?: true };
  canManage: boolean;
  workspace: Periods;
  mine: Periods;
  people: ({ id: string; name: string } & Periods)[];
  /** The people with a money limit of their own (absent on older servers, which sent everyone in `people`). */
  moneyPeople?: ({ id: string; name: string } & Periods)[];
  providers: ({ provider: string } & Periods)[];
  teams: ({ id: string; name: string } & Periods)[];
  projects: ({ id: string; name: string; teamId: string } & Periods)[];
  estimate: {
    asOf: string | null;
    unpricedModels?: { provider: string; model: string; tokens: number }[];
  };
}

export type MoneyKind = "workspace" | "person" | "people" | "providers" | "teams" | "projects";

// The card reads no page of the people: one row of them is asked for, the least a page holds.
const path = (userId: string, org: string) =>
  `/api/governance/${encodeURIComponent(org)}/spend?user=${encodeURIComponent(userId)}&limit=1`;

export const moneyApi = {
  spend: (userId: string, org: string) => getJson<{ spend: MoneySpend }>(path(userId, org)),
  set: (userId: string, org: string, body: { money?: Partial<MoneyCaps>; tokensToo?: boolean }) =>
    sendJson<{ spend: MoneySpend }>("PUT", path(userId, org), body),
};

// ---- pure parts ------------------------------------------------------------------------------

/**
 * Dollars as a person types them: "50", "$1,250.50", "0.5". Empty is no limit (null); what is
 * not an amount of at least a cent and at most a billion is undefined.
 */
export function parseUsd(raw: string): number | null | undefined {
  const s = raw
    .trim()
    .replace(/^\$/, "")
    .replace(/[,\s_]/g, "");
  if (!s) return null;
  if (!/^\d+(?:\.\d{1,2})?$|^\.\d{1,2}$/.test(s)) return undefined;
  const n = Math.round(Number(s) * 100) / 100;
  if (!Number.isFinite(n) || n > 1_000_000_000) return undefined;
  return n === 0 ? null : n;
}

/** A money limit as its field shows it: "50", "12.50"; empty for none. */
export function usdField(n: number | null): string {
  if (n === null) return "";
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** One money limit that is set: whose it is, what it is, and what the period has cost by estimate. */
export interface MoneyRow {
  kind: MoneyKind;
  /** The id within its kind; empty for the workspace and for every person. */
  id: string;
  /** A name for the scope; null where the caller names it (the workspace, every person). */
  name: string | null;
  cap: Cap;
  cost: { day: number | null; month: number | null } | null;
}

/** Every money limit of a workspace, in the order the page lists them. */
export function moneyRows(view: MoneySpend): MoneyRow[] {
  const m = view.policy.money;
  if (!m) return [];
  const set = (c: Cap | undefined): c is Cap =>
    Boolean(c) && (c?.day !== null || c?.month !== null);
  const costOf = (p: Periods | undefined) => (p ? { day: p.day.cost, month: p.month.cost } : null);
  const out: MoneyRow[] = [];
  if (set(m.workspace))
    out.push({
      kind: "workspace",
      id: "",
      name: null,
      cap: m.workspace,
      cost: costOf(view.workspace),
    });
  if (set(m.person)) out.push({ kind: "person", id: "", name: null, cap: m.person, cost: null });
  const named = <T extends Periods>(
    kind: MoneyKind,
    caps: Record<string, Cap>,
    find: (id: string) => (T & { name?: string }) | undefined,
  ) => {
    for (const [id, cap] of Object.entries(caps)) {
      if (!set(cap)) continue;
      const row = find(id);
      out.push({ kind, id, name: row?.name ?? id, cap, cost: costOf(row) });
    }
  };
  // The people are a page: the ones with a money limit come named beside it (`moneyPeople`).
  const people = [...(view.moneyPeople ?? []), ...view.people];
  named("people", m.people, (id) => people.find((p) => p.id === id));
  named("teams", m.teams, (id) => view.teams.find((t) => t.id === id));
  named("projects", m.projects, (id) => view.projects.find((p) => p.id === id));
  named("providers", m.providers, (id) => view.providers.find((p) => p.provider === id));
  return out;
}

/** The request that sets (or, with an empty cap, removes) one money limit, keeping the others of its kind. */
export function moneyChange(
  view: MoneySpend,
  kind: MoneyKind,
  id: string,
  cap: Cap,
): { money: Partial<MoneyCaps> } {
  if (kind === "workspace" || kind === "person") return { money: { [kind]: cap } };
  const next = { ...(view.policy.money?.[kind] ?? {}) };
  if (cap.day === null && cap.month === null) delete next[id];
  else next[id] = cap;
  return { money: { [kind]: next } };
}

/**
 * A limit as it was typed: `usd` rounds an estimate of a hundred dollars or more to whole
 * dollars, and a limit of $150.50 must not read as $151.
 */
function limitUsd(n: number): string {
  if (Number.isInteger(n) || n < 100) return usd(n);
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "$50.00 a day, $1,200 a month": a money limit as a sentence says it. */
export function capText(cap: Cap, words: { day: string; month: string }): string {
  return [
    cap.day !== null ? `${limitUsd(cap.day)} ${words.day}` : null,
    cap.month !== null ? `${limitUsd(cap.month)} ${words.month}` : null,
  ]
    .filter(Boolean)
    .join(", ");
}
