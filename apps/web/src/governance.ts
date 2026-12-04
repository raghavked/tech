/**
 * Governance in the client (docs/26_governance.md): the shapes the server answers
 * (packages/server/src/auditApi.ts, audit.ts, governance.ts), the calls, and the small pure
 * parts the pages share: how a row's line reads, how a limit is typed and shown.
 */
import { compactTokens } from "@henosis/kernel";
import { getJson, HttpError, sendJson } from "./api.js";
import { authHeaders } from "./identity.js";
import { apiUrl } from "./shell.js";

export type AuditKind =
  | "turn"
  | "council"
  | "desk"
  | "skill-draft"
  | "guard"
  | "export"
  | "delete"
  | "policy"
  | "admin";
export const AUDIT_KINDS: readonly AuditKind[] = [
  "turn",
  "council",
  "desk",
  "skill-draft",
  "guard",
  "export",
  "delete",
  "policy",
  "admin",
];

export type AuditAction =
  | "read"
  | "write"
  | "command"
  | "web"
  | "send"
  | "connector"
  | "memory"
  | "skill"
  | "plan"
  | "approval";
export const AUDIT_ACTIONS: readonly AuditAction[] = [
  "read",
  "write",
  "command",
  "web",
  "send",
  "connector",
  "memory",
  "skill",
  "plan",
  "approval",
];

export interface AuditPerson {
  id: string;
  name: string;
}

/** What one call of a connector gave back, by name and never by content. */
export interface AuditReturned {
  connector: string;
  tool: string;
  count: number;
  ids: string[];
}

export interface AuditRow {
  /** What each connector call of the run returned, by name; absent when none did or it is withheld. */
  returned?: AuditReturned[];
  id: string;
  kind: AuditKind;
  at: number | null;
  orgId: string;
  projectId: string | null;
  sessionId: string | null;
  title: string | null;
  branch: string | null;
  turn: number | null;
  agent: string;
  provider: string;
  model: string;
  askedBy: AuditPerson[];
  spender: string | null;
  outcome: string;
  touched: { files: string[]; hosts: string[]; connectors: string[]; skills: string[] };
  changed: {
    files: { path: string; added: number | null; removed: number | null; deleted: boolean }[];
    commands: string[];
    sends: { tool: string; destination: string }[];
    memory: string[];
    planSteps: string[];
  };
  refused: string[];
  approvals: {
    call: string;
    decision: "approved" | "denied" | "pending";
    by: (AuditPerson & { vote: "approve" | "deny" })[];
  }[];
  tools: Record<string, number>;
  counts: {
    filesRead: number;
    memoryRead: number;
    hosts: number;
    connectorsRead: number;
    skillsRead: number;
    filesChanged: number;
    commands: number;
    sends: number;
    memoryWritten: number;
    planSteps: number;
  };
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  tokens: number;
  proof: {
    branch: string;
    firstSeq: number;
    lastSeq: number;
    firstId: string;
    lastId: string;
  } | null;
  actions: AuditAction[];
  destinations: string[];
  withheld: boolean;
  deleted: {
    at: number;
    by: string | null;
    byName?: string | null;
    reason: "retention" | "admin";
  } | null;
  note: string;
}

export interface AuditPage {
  rows: AuditRow[];
  total: number;
  offset: number;
  next: number | null;
  standing: "admin" | "lead";
  facets: {
    people: AuditPerson[];
    /** The first few projects the reader may filter by, with the one filtered by. */
    projects: { id: string; name: string }[];
    /** How many there are in all (absent on older servers, which sent every one). */
    projectsTotal?: number;
  };
}

export interface AuditFilters {
  from: string;
  to: string;
  person: string;
  agent: string;
  project: string;
  session: string;
  action: string;
  dest: string;
  changed: boolean;
}

export const NO_FILTERS: AuditFilters = {
  from: "",
  to: "",
  person: "",
  agent: "",
  project: "",
  session: "",
  action: "",
  dest: "",
  changed: false,
};

export interface Standing {
  standing: "admin" | "lead" | null;
  canAudit: boolean;
  canManage: boolean;
}

export interface VerifyOne {
  sessionId: string;
  ok: boolean;
  events: number;
  branches: number;
  problem: { branch: string; seq: number; reason: string } | null;
}

export interface VerifyAll {
  checked: number;
  intact: number;
  events: number;
  broken: VerifyOne[];
}

export interface Cap {
  day: number | null;
  month: number | null;
}

export interface CapUse {
  limit: number | null;
  used: number;
}

export interface SpendPolicy {
  workspace: Cap;
  person: Cap;
  people: Record<string, Cap>;
  providers: Record<string, Cap>;
}

export interface SpendView {
  policy: SpendPolicy;
  canManage: boolean;
  day: string;
  month: string;
  workspace: { day: CapUse; month: CapUse };
  mine: { day: CapUse; month: CapUse };
  /** A page of the people, the heaviest spenders of the month first. */
  people: SpendPerson[];
  /** Everyone, and those the filter kept (absent on older servers, which sent every person). */
  peopleTotal?: number;
  peopleMatched?: number;
  peopleOffset?: number;
  /** The people at or near a limit of theirs, whatever page they are on, and how many in all. */
  watch?: SpendPerson[];
  watchTotal?: number;
  providers: { provider: string; day: CapUse; month: CapUse }[];
}

export interface SpendPerson {
  id: string;
  name: string;
  day: CapUse;
  month: CapUse;
  own: boolean;
}

/** Which page of the people a spend view is asked for. */
export interface SpendPeopleQuery {
  q?: string;
  offset?: number;
  limit?: number;
}

function spendQuery(page: SpendPeopleQuery = {}): string {
  const p = new URLSearchParams();
  if (page.q?.trim()) p.set("q", page.q.trim());
  if (page.offset) p.set("offset", String(page.offset));
  if (page.limit) p.set("limit", String(page.limit));
  return p.toString();
}

export interface RetentionView {
  days: number | null;
  canManage: boolean;
  nextSweepAt: number | null;
  sessions: number;
  due: number;
  exempt: number;
}

/** The query string of a set of filters (and the page), as the server reads it. */
export function auditQuery(f: AuditFilters, page?: { limit: number; offset: number }): string {
  const p = new URLSearchParams();
  for (const k of [
    "from",
    "to",
    "person",
    "agent",
    "project",
    "session",
    "action",
    "dest",
  ] as const)
    if (f[k].trim()) p.set(k, f[k].trim());
  if (f.changed) p.set("changed", "1");
  if (page) {
    p.set("limit", String(page.limit));
    if (page.offset) p.set("offset", String(page.offset));
  }
  return p.toString();
}

/** How many filters are set, for the phone's "Filters (2)". */
export function filterCount(f: AuditFilters): number {
  return (
    (["from", "to", "person", "agent", "project", "session", "action", "dest"] as const).filter(
      (k) => f[k].trim(),
    ).length + (f.changed ? 1 : 0)
  );
}

const base = (userId: string, org: string, rest = "", query = "") =>
  `/api/governance/${encodeURIComponent(org)}${rest}?user=${encodeURIComponent(userId)}${
    query ? `&${query}` : ""
  }`;

/** Fetch a file with the person's sign-in and hand it to the browser to save. */
async function download(url: string, fallbackName: string): Promise<void> {
  const res = await fetch(apiUrl(url), { headers: authHeaders() });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new HttpError(res.status, data.error ?? `${res.status} ${res.statusText}`);
  }
  const name =
    res.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] ?? fallbackName;
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export const governanceApi = {
  standing: (userId: string, org: string) => getJson<Standing>(base(userId, org)),
  audit: (userId: string, org: string, f: AuditFilters, page: { limit: number; offset: number }) =>
    getJson<AuditPage>(base(userId, org, "/audit", auditQuery(f, page))),
  exportAudit: (userId: string, org: string, f: AuditFilters, format: "csv" | "json") =>
    download(base(userId, org, `/audit.${format}`, auditQuery(f)), `audit-${org}.${format}`),
  verify: (userId: string, org: string, sessionId: string) =>
    getJson<{ result: VerifyOne }>(
      base(userId, org, "/verify", `session=${encodeURIComponent(sessionId)}`),
    ),
  verifyAll: (userId: string, org: string, f: AuditFilters) =>
    getJson<VerifyAll>(base(userId, org, "/verify", `all=1&${auditQuery(f)}`)),
  /** The limits and this period's use; the people are a page the server filters by name or id. */
  spend: (userId: string, org: string, page: SpendPeopleQuery = {}) =>
    getJson<{ spend: SpendView }>(base(userId, org, "/spend", spendQuery(page))),
  /**
   * Set limits. `peopleChanges` names the people whose limit changes and leaves everybody
   * else's; the answer is the page of people the admin is looking at, so `page` rides along.
   */
  setSpend: (
    userId: string,
    org: string,
    body: Partial<SpendPolicy> & { peopleChanges?: Record<string, Cap> },
    page: SpendPeopleQuery = {},
  ) => sendJson<{ spend: SpendView }>("PUT", base(userId, org, "/spend", spendQuery(page)), body),
  /** The projects the reader may filter the trail by, found by name a few at a time. */
  auditProjects: (userId: string, org: string, q: string, limit: number) =>
    getJson<{ projects: { id: string; name: string }[]; total: number; matched: number }>(
      base(userId, org, "/audit/projects", `q=${encodeURIComponent(q)}&limit=${limit}`),
    ),
  retention: (userId: string, org: string) =>
    getJson<{ retention: RetentionView }>(base(userId, org, "/retention")),
  setRetention: (userId: string, org: string, days: number | null) =>
    sendJson<{ retention: RetentionView }>("PUT", base(userId, org, "/retention"), { days }),
  exportWorkspace: (userId: string, org: string) =>
    download(base(userId, org, "/export.zip"), `henosis-${org}.zip`),
  deleteSession: (userId: string, org: string, sessionId: string, confirm: string) =>
    sendJson<{ deleted: string }>(
      "POST",
      base(userId, org, `/sessions/${encodeURIComponent(sessionId)}/delete`),
      { confirm },
    ),
};

// ---- small pure parts ----------------------------------------------------------------------

/**
 * A limit as a person types it: "2M", "150k", "2,000,000", "0.5m". Empty is no limit (null);
 * anything that is not a number of tokens is `undefined`, and the field says so.
 */
export function parseTokens(raw: string): number | null | undefined {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[,\s_]/g, "");
  if (!s) return null;
  const m = s.match(/^(\d+(?:\.\d+)?)([kmb]?)$/);
  if (!m) return undefined;
  const scale = m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : m[2] === "b" ? 1e9 : 1;
  const n = Math.round(Number(m[1]) * scale);
  if (!Number.isFinite(n) || n > 1e15) return undefined;
  return n === 0 ? null : n;
}

/** A limit as its field shows it: "2M", "150k", or empty for none. */
export function tokensField(n: number | null): string {
  return n === null ? "" : compactTokens(n);
}

/** Where a cap stands: no limit, under, near (80 % and up) or over (at the limit and past it). */
export function capTone(use: CapUse): "none" | "under" | "near" | "over" {
  if (use.limit === null || use.limit <= 0) return "none";
  if (use.used >= use.limit) return "over";
  return use.used / use.limit >= 0.8 ? "near" : "under";
}

/** The people who are near or over a limit of theirs, the ones over first. */
export function nearOrOver(
  view: Pick<SpendView, "people" | "watch">,
): { id: string; name: string; tone: "near" | "over"; use: CapUse; period: "day" | "month" }[] {
  const out: ReturnType<typeof nearOrOver> = [];
  // The server names them whatever page of the people they are on; an older one sent everyone.
  for (const p of view.watch ?? view.people) {
    for (const period of ["day", "month"] as const) {
      const tone = capTone(p[period]);
      if (tone === "near" || tone === "over") {
        out.push({ id: p.id, name: p.name, tone, use: p[period], period });
        break;
      }
    }
  }
  return out.sort((a, b) =>
    a.tone === b.tone ? a.name.localeCompare(b.name) : a.tone === "over" ? -1 : 1,
  );
}

/** How many things a run touched and changed, for the table's two figures. */
export function rowTotals(r: AuditRow): { touched: number; changed: number } {
  const c = r.counts;
  return {
    touched: c.filesRead + c.memoryRead + c.hosts + c.connectorsRead + c.skillsRead,
    changed: c.filesChanged + c.commands + c.sends + c.memoryWritten + c.planSteps,
  };
}

/** `#/audit/<org>`: the trail, with a session's rows when one is named. */
export function auditHref(org: string, sessionId?: string): string {
  return `#/audit/${encodeURIComponent(org)}${
    sessionId ? `?session=${encodeURIComponent(sessionId)}` : ""
  }`;
}
