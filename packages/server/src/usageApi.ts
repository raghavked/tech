/**
 * Token usage across the store, for GET /api/usage.
 *
 *   GET /api/usage?org=&team=&project=&owner=&since=<seq>&sessions=&sessionsOffset=&people=&peopleOffset=
 *     -> UsageReport
 *
 * `owner` narrows the report to one person's sessions; `user` is only who is asking.
 *
 * At size. The totals, the projects, the providers and the forecast are over everything in
 * scope; the two lists that grow with a company are sent a page at a time, heaviest first:
 * `bySession` (100 unless `sessions` asks, 500 at most) and `byUser` (the same with `people`),
 * with `sessionsTotal`, `usersTotal` and `turnsCounted` saying what the whole lists held.
 * Only the ledgers and logs in scope are read: a report on one workspace does not read
 * another's. What a session at rest contributed is kept in memory once it was counted
 * (`UsageMemo`) and counted again only when its ledger row says it moved, and a project
 * that is not open keeps its folded ledger the same way, so the second report of a workspace
 * reads no log at all. The cache is this process's: the first report after a start reads
 * each log in scope once.
 *
 * The numbers come from the session logs: every `agent.model.completed` event carries the
 * usage the model reported, summed over the own events of every branch (inherited history is
 * counted once, on the branch that wrote it). The project ledgers supply what the logs do
 * not: which project a session was registered in, the owner's name, the project's name, and
 * the last reported usage of a session whose log is no longer on disk. Live hosts are read
 * in memory so unflushed events count; everything else is folded from disk.
 *
 * Clock: events carry `ts` as a Lamport clock and the store keeps no wall-clock time (see
 * storage.ts), so the report cannot be sliced by day. `since` is therefore a seq on the
 * logical clock (events with seq > since count), and the time series is `byTurnBucket`:
 * usage grouped by the agent turn it was spent in, ten turns per bucket, which is the one
 * axis every session shares. An ISO `since` is accepted, ignored, and named in `warnings`.
 * `turns=N` is the range control's unit: only the last N agent turns of every session count.
 *
 * Every row carries its `usage` with the in/out split (the charts are labelled "in + out"),
 * `cache` reports what never counts against a budget, each project row carries its budget
 * (Decision 8: the ledger policy's number, else the sum of its sessions' budgets) and
 * `forecast` reads the pace against the budget in scope, in turns rather than days.
 *
 * Councils (docs/19_council.md): what the member models said in a council is in the chat
 * log as `council.said` with usage, outside any session. It is reported per person in
 * `byCouncil` (a model's owner; the convener for a shared team agent), counted in `totals`
 * and in the person's `byUser` row, and sliced by the group's scope for the org, team and
 * project filters. The work a council assigns runs in ordinary sessions and is counted there.
 *
 * Providers: every model call's event names the model id and, since workspaces bring keys for
 * several providers, whose API answered (`agent.model.completed`, `council.said`). `byProvider`
 * sums the same usage by provider, by model within it and by person within it, and each
 * `byUser` row carries the person's spend by provider. A call whose log names no provider is
 * read from its model id where that tells (the scripted stand-in is `demo`), else `unrecorded`.
 */
import { Chat, type ChatEvent, type ChatState, type SerializedChat } from "@henosis/chat";
import { Project, type ProjectState, projectBudget, type SerializedLedger } from "@henosis/fleet";
import { type SerializedLog, Session } from "@henosis/kernel";
import {
  addUsage,
  type Usage,
  type UsageCouncilRow,
  type UsageForecast,
  type UsageProjectRow,
  type UsageProviderRow,
  type UsageQuery,
  type UsageReport,
  type UsageSessionRow,
  type UsageTurnBucket,
  type UsageUserRow,
  usageTotal,
  ZERO_USAGE,
} from "@henosis/protocol";
import type { ChatHost } from "./chatHost.js";
import type { OrgRegistry } from "./orgs.js";
import type { ProjectHost } from "./projectHost.js";
import { FileStore, type LiveStore } from "./store/index.js";

export const USAGE_PATH = "/api/usage";

/** Turns per bucket of the `byTurnBucket` series. */
export const TURN_BUCKET = 10;

/** What one session adds to a report over its whole log. */
interface Contribution {
  row: UsageSessionRow;
  /** Usage by turn bucket: `[from, usage, calls]`. */
  buckets: [number, Usage, number][];
  /** Usage by provider and model: `[provider, model, usage, calls]`. */
  spend: [string, string, Usage, number][];
}

/**
 * What a server keeps between two reports: each session's contribution with the ledger row it
 * was counted under, and the folded ledger of each project that is not open with the seq it
 * was folded at.
 */
export class UsageMemo {
  readonly sessions = new Map<string, { key: string; c: Contribution }>();
  readonly ledgers = new Map<string, { seq: number; state: ProjectState }>();
  /** Logs and ledgers read from the store by the last report (what a test and a measure read). */
  lastRead = { logs: 0, ledgers: 0 };
}

/** The most sessions' contributions kept; past it the cache starts again. */
const CACHE_MAX = 100_000;

export interface UsageSource {
  root: string;
  /** Where the logs and ledgers not hosted live; a `FileStore` on `root` when absent. */
  store?: LiveStore | undefined;
  /** Live project hosts; their sessions and ledgers are read in memory. */
  projects: Map<string, ProjectHost>;
  /** Live chat hosts by org; their council events are read in memory, other orgs' from the store. */
  chats?: Map<string, ChatHost> | undefined;
  orgs: Pick<OrgRegistry, "project" | "user">;
  /** Kept between reports; without one every report reads every log in scope. */
  cache?: UsageMemo | undefined;
  /**
   * The ledger seq a project that is not open stands at (its summary says), or null when
   * unknown. A ledger folded at that seq is not read again.
   */
  ledgerSeq?: ((projectId: string) => number | null) | undefined;
}

/** Rows of `bySession` and `byUser` on one page, and the most one request may ask for. */
export const USAGE_PAGE = 100;
export const USAGE_PAGE_MAX = 500;
/** People listed under each provider of `byProvider` unless `providerPeople` asks for more. */
export const USAGE_PROVIDER_PEOPLE = 20;

/**
 * Cut the long lists of a report to the page asked for, and say what they held: the sessions
 * (`sessions`, `sessionsOffset`), the people (`people`, `peopleOffset`) and the people under
 * each provider (`providerPeople`, `providerPeopleOffset`). Applied
 * last, after private sessions were withheld, so a page never counts what the reader may not see.
 */
export function pageUsage(report: UsageReport, params: URLSearchParams): UsageReport {
  const num = (key: string, fallback: number, max: number): number => {
    const raw = params.get(key);
    const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
  };
  const cut = <T>(rows: T[], limitKey: string, offsetKey: string): T[] => {
    const limit = Math.max(1, num(limitKey, USAGE_PAGE, USAGE_PAGE_MAX));
    const offset = num(offsetKey, 0, Number.MAX_SAFE_INTEGER);
    return rows.slice(offset, offset + limit);
  };
  return {
    ...report,
    bySession: cut(report.bySession, "sessions", "sessionsOffset"),
    byUser: cut(report.byUser, "people", "peopleOffset"),
    // Each provider names the people who spent the most there, with how many there are in all.
    byProvider: report.byProvider.map((p) => {
      const limit = Math.max(1, num("providerPeople", USAGE_PROVIDER_PEOPLE, USAGE_PAGE_MAX));
      const offset = num("providerPeopleOffset", 0, Number.MAX_SAFE_INTEGER);
      return { ...p, users: p.users.slice(offset, offset + limit), usersTotal: p.users.length };
    }),
    sessionsTotal: report.bySession.length,
    usersTotal: report.byUser.length,
    turnsCounted: report.bySession.reduce((n, r) => n + r.turns, 0),
  };
}

export function usageQueryOf(params: URLSearchParams): UsageQuery {
  const out: UsageQuery = {};
  for (const k of ["org", "team", "project"] as const) {
    const v = params.get(k)?.trim();
    if (v) out[k] = v;
  }
  // `owner` filters by the person whose sessions are counted. `user` is who is asking (every
  // route's identity parameter) and never narrows the report: an admin reads the whole workspace.
  const owner = params.get("owner")?.trim();
  if (owner) out.user = owner;
  const since = params.get("since")?.trim();
  if (since) out.since = since;
  const turns = params.get("turns")?.trim();
  if (turns) out.turns = turns;
  return out;
}

/** The budget's amber line, as a fraction; the same 0.8 every meter uses. */
export const BUDGET_WARN = 0.8;

export function computeUsage(src: UsageSource, q: UsageQuery = {}): UsageReport {
  const warnings: string[] = [];
  const since = sinceSeq(q.since, warnings);
  const lastTurns = turnsOf(q.turns, warnings);
  if (src.cache) {
    src.cache.lastRead = { logs: 0, ledgers: 0 };
    if (src.cache.sessions.size > CACHE_MAX) src.cache.sessions.clear();
  }
  const ledgers = loadLedgers(src, q);
  const rows: UsageSessionRow[] = [];
  const buckets = new Map<number, UsageTurnBucket>();
  const seen = new Set<string>();
  const spend = new ProviderSpend();

  const keep = (projectId: string, ownerId: string): boolean => {
    if (q.project && q.project !== projectId) return false;
    if (q.user && q.user !== ownerId) return false;
    if (q.org || q.team) {
      const ref = src.orgs.project(projectId);
      if (!ref) return false;
      if (q.org && ref.orgId !== q.org) return false;
      if (q.team && ref.teamId !== q.team) return false;
    }
    return true;
  };

  const cache = src.cache;
  const whole = since === null && lastTurns === null;
  const take = (c: Contribution) => {
    rows.push(c.row);
    for (const [from, usage, calls] of c.buckets) addBucket(buckets, from, usage, calls);
    for (const [provider, model, usage, calls] of c.spend)
      spend.add(provider, model, c.row.ownerId, usage, calls);
  };
  /** Fold one session's log into what it adds; null when it is out of scope. */
  const count = (sessionId: string, session: Session): Contribution | null => {
    const st = session.state();
    const ledgerRow = ledgers.get(st.projectId)?.sessions[sessionId];
    const ownerId = st.ownerId ?? ledgerRow?.ownerId ?? "unknown";
    if (!keep(st.projectId, ownerId)) return null;
    let usage: Usage = { ...ZERO_USAGE };
    let turns = 0;
    const own = new Map<number, UsageTurnBucket>();
    const calls = new Map<string, [string, string, Usage, number]>();
    // The last N turns: everything spent in turn numbers above `st.turn - N`.
    const fromTurn = lastTurns === null ? 0 : Math.max(0, st.turn - lastTurns);
    for (const branch of session.branches()) {
      for (const e of session.log.ownEvents(branch)) {
        if (since !== null && e.seq <= since) continue;
        if (e.kind === "agent.turn.ended" && e.payload.turn > fromTurn) turns++;
        if (e.kind === "agent.model.completed" && e.payload.usage && e.payload.turn > fromTurn) {
          usage = addUsage(usage, e.payload.usage);
          bucket(own, e.payload.turn, e.payload.usage);
          const provider = providerOfCall(e.payload.provider, e.payload.model);
          const key = `${provider}\n${e.payload.model}`;
          const had = calls.get(key) ?? [provider, e.payload.model, { ...ZERO_USAGE }, 0];
          had[2] = addUsage(had[2], e.payload.usage);
          had[3] += 1;
          calls.set(key, had);
        }
      }
    }
    return {
      row: {
        projectId: st.projectId,
        sessionId,
        title: st.title || ledgerRow?.title || sessionId,
        ownerId,
        usage,
        turns,
        budget: st.policy.tokenBudget ?? null,
      },
      buckets: [...own.values()].map((b) => [b.from, b.usage, b.calls]),
      spend: [...calls.values()],
    };
  };
  const store = src.store ?? new FileStore(src.root);
  const stored = (sessionId: string): Session | null => {
    try {
      const log = store.readLog("session", sessionId) as SerializedLog | null;
      if (cache) cache.lastRead.logs += 1;
      return log ? Session.fromSerialized(log) : null;
    } catch {
      // a malformed id or log is simply not a session
      return null;
    }
  };

  // Sessions that are hosted: read in memory, so events not yet written count.
  const hosted = new Map<string, Session>();
  for (const host of src.projects.values())
    for (const [id, h] of host.hosts) hosted.set(id, h.session);
  for (const [sessionId, session] of hosted) {
    seen.add(sessionId);
    const c = count(sessionId, session);
    if (c) take(c);
  }
  // Sessions at rest that a ledger in scope lists. What one added is kept with the ledger row
  // it was counted under (its turn, its status, its tokens): a session spends only inside a
  // turn, and a turn's end is reported to the ledger.
  for (const [projectId, ledger] of ledgers) {
    for (const ss of Object.values(ledger.sessions)) {
      if (seen.has(ss.sessionId) || !keep(projectId, ss.ownerId)) continue;
      const key = `${projectId}|${ss.ownerId}|${ss.title}|${ss.report?.turn ?? -1}|${ss.report?.status ?? ""}|${usageTotal(ss.report?.usage)}|${ss.report?.budget ?? ""}`;
      const held = whole ? cache?.sessions.get(ss.sessionId) : undefined;
      if (held && held.key === key) {
        seen.add(ss.sessionId);
        take(held.c);
        continue;
      }
      const session = stored(ss.sessionId);
      if (!session) continue;
      seen.add(ss.sessionId);
      const c = count(ss.sessionId, session);
      if (!c) continue;
      if (whole) cache?.sessions.set(ss.sessionId, { key, c });
      take(c);
    }
  }
  // A report over everything (no workspace, team or project named: a one-organisation server)
  // also counts a log no ledger lists.
  if (!q.org && !q.team && !q.project)
    for (const id of store.listLogs("session")) {
      if (seen.has(id)) continue;
      const session = stored(id);
      if (!session) continue;
      seen.add(id);
      const c = count(id, session);
      if (c) take(c);
    }

  // Sessions a ledger still lists but whose log is gone: the last report is all that is left.
  for (const [projectId, ledger] of ledgers) {
    for (const ss of Object.values(ledger.sessions)) {
      if (seen.has(ss.sessionId) || !keep(projectId, ss.ownerId)) continue;
      seen.add(ss.sessionId);
      const usage = whole ? (ss.report?.usage ?? { ...ZERO_USAGE }) : { ...ZERO_USAGE };
      // Its log is gone, and with it which provider each call went to.
      if (usageTotal(usage) > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0)
        spend.add(UNRECORDED, "", ss.ownerId, usage, 0);
      rows.push({
        projectId,
        sessionId: ss.sessionId,
        title: ss.title,
        ownerId: ss.ownerId,
        usage,
        turns: whole ? (ss.report?.turn ?? 0) : 0,
        budget: ss.report?.budget ?? null,
      });
    }
  }

  rows.sort((a, b) => usageTotal(b.usage) - usageTotal(a.usage) || cmp(a.sessionId, b.sessionId));
  let totals = rows.reduce((t, r) => addUsage(t, r.usage), { ...ZERO_USAGE } as Usage);

  const users = new Map<string, UsageUserRow>();
  const projects = new Map<string, UsageProjectRow>();
  for (const r of rows) {
    const u = users.get(r.ownerId) ?? {
      userId: r.ownerId,
      name: nameOfUser(src, ledgers, r.projectId, r.ownerId),
      usage: { ...ZERO_USAGE },
    };
    u.usage = addUsage(u.usage, r.usage);
    users.set(r.ownerId, u);
    const p = projects.get(r.projectId) ?? {
      projectId: r.projectId,
      name: nameOfProject(src, ledgers, r.projectId),
      usage: { ...ZERO_USAGE },
      budget: null,
      budgetSource: null,
    };
    p.usage = addUsage(p.usage, r.usage);
    projects.set(r.projectId, p);
  }
  // Decision 8: a project's budget is the ledger policy's number when a lead set one, else the
  // sum of its open sessions' budgets (read from the logs here, where the policy is known).
  for (const p of projects.values()) {
    const ledger = ledgers.get(p.projectId);
    const budgets = new Map<string, number | null>();
    for (const r of rows) if (r.projectId === p.projectId) budgets.set(r.sessionId, r.budget);
    if (ledger) {
      const b = projectBudget(ledger, budgets);
      p.budget = b.budget;
      p.budgetSource = b.source;
    } else {
      let sum = 0;
      for (const b of budgets.values()) if (b) sum += b;
      p.budget = sum > 0 ? sum : null;
      p.budgetSource = sum > 0 ? "sessions" : null;
    }
  }
  // Councils: what each person's models said, from the chat logs.
  const councils = councilRows(src, q, since, ledgers, spend);
  for (const c of councils) {
    totals = addUsage(totals, c.usage);
    const u = users.get(c.userId) ?? { userId: c.userId, name: c.name, usage: { ...ZERO_USAGE } };
    u.usage = addUsage(u.usage, c.usage);
    users.set(c.userId, u);
  }
  const byTotal = <T extends { usage: Usage }>(xs: T[], key: (x: T) => string) =>
    xs.sort((a, b) => usageTotal(b.usage) - usageTotal(a.usage) || cmp(key(a), key(b)));
  const byProject = byTotal([...projects.values()], (p) => p.projectId);
  const turnsCounted = rows.reduce((n, r) => n + r.turns, 0);
  const seenInput = totals.input + totals.cacheRead;

  const nameOf = (userId: string) => users.get(userId)?.name ?? userId;
  for (const u of users.values()) u.providers = spend.ofUser(u.userId);
  return {
    totals,
    bySession: rows,
    byUser: byTotal([...users.values()], (u) => u.userId),
    byProject,
    byCouncil: byTotal(councils, (c) => c.userId),
    byProvider: spend.rows(nameOf),
    byTurnBucket: [...buckets.values()].sort((a, b) => a.from - b.from),
    cache: {
      read: totals.cacheRead,
      write: totals.cacheWrite,
      shareOfInput: seenInput ? totals.cacheRead / seenInput : 0,
    },
    forecast: forecastOf(usageTotal(totals), turnsCounted, byProject, rows),
    since,
    turns: lastTurns,
    clock: "logical",
    warnings,
  };
}

/**
 * The pace against the budget in scope: tokens per counted turn, carried forward until the
 * budget's 80 % line and its end. The budget is the sum of the project budgets in scope, and
 * like is compared with like: only what the projects that carry a budget spent, at their own
 * pace, is read against it. A project without one contributes neither budget nor spend, and
 * the forecast says so in its method line. With no budget in scope the pace is the whole
 * range's (`everything`, `everyTurn`: sessions and councils together).
 */
export function forecastOf(
  everything: number,
  everyTurn: number,
  byProject: readonly UsageProjectRow[],
  bySession: readonly Pick<UsageSessionRow, "projectId" | "turns">[],
): UsageForecast {
  const withBudget = byProject.filter((p) => p.budget !== null);
  const budget = withBudget.length ? withBudget.reduce((n, p) => n + (p.budget ?? 0), 0) : null;
  const budgeted = new Set(withBudget.map((p) => p.projectId));
  const spent =
    budget === null ? everything : withBudget.reduce((n, p) => n + usageTotal(p.usage), 0);
  const turns =
    budget === null
      ? everyTurn
      : bySession.reduce((n, r) => n + (budgeted.has(r.projectId) ? r.turns : 0), 0);
  const perTurn = turns > 0 ? spent / turns : 0;
  const left = (line: number): number | null => {
    if (budget === null || perTurn <= 0) return null;
    return Math.max(0, Math.ceil((budget * line - spent) / perTurn));
  };
  const unbudgeted = byProject.length - withBudget.length;
  const method =
    budget === null
      ? "No budget in scope: the pace is tokens per agent turn over the counted range."
      : unbudgeted
        ? `The pace is tokens per agent turn in the ${withBudget.length} budgeted of ${byProject.length} projects, carried forward against their budget; the projects without one are not counted against it. The budget is soft: the meter turns amber at 80 %, then red, and nothing stops.`
        : "The pace is tokens per agent turn over the counted range, carried forward against the budget. The budget is soft: the meter turns amber at 80 %, then red, and nothing stops.";
  return {
    budget,
    spent,
    turns,
    perTurn: Math.round(perTurn),
    turnsToWarn: left(BUDGET_WARN),
    turnsToBudget: left(1),
    method,
  };
}

// ---- internals ---------------------------------------------------------------------------

/** What a call is filed under when its log names neither a provider nor a model that tells. */
const UNRECORDED = "unrecorded";

/** Whose API a call went to: what the log recorded, else what the model id tells. */
export function providerOfCall(provider: string | undefined, model: string | undefined): string {
  if (provider) return provider;
  if (model?.startsWith("scripted")) return "demo";
  if (model?.startsWith("claude")) return "anthropic";
  return UNRECORDED;
}

/** Usage summed by provider, and within a provider by model and by person. */
class ProviderSpend {
  private readonly providers = new Map<
    string,
    {
      usage: Usage;
      calls: number;
      models: Map<string, { usage: Usage; calls: number }>;
      users: Map<string, Usage>;
    }
  >();

  add(provider: string, model: string, userId: string, usage: Usage, calls = 1): void {
    const p = this.providers.get(provider) ?? {
      usage: { ...ZERO_USAGE },
      calls: 0,
      models: new Map(),
      users: new Map(),
    };
    p.usage = addUsage(p.usage, usage);
    p.calls += calls;
    const m = p.models.get(model) ?? { usage: { ...ZERO_USAGE }, calls: 0 };
    m.usage = addUsage(m.usage, usage);
    m.calls += calls;
    p.models.set(model, m);
    p.users.set(userId, addUsage(p.users.get(userId) ?? { ...ZERO_USAGE }, usage));
    this.providers.set(provider, p);
  }

  /** One person's spend by provider, largest first. */
  ofUser(userId: string): { provider: string; usage: Usage }[] {
    const out: { provider: string; usage: Usage }[] = [];
    for (const [provider, p] of this.providers) {
      const usage = p.users.get(userId);
      if (usage) out.push({ provider, usage });
    }
    return out.sort(
      (a, b) => usageTotal(b.usage) - usageTotal(a.usage) || cmp(a.provider, b.provider),
    );
  }

  rows(nameOf: (userId: string) => string): UsageProviderRow[] {
    const desc = <T extends { usage: Usage }>(xs: T[], key: (x: T) => string) =>
      xs.sort((a, b) => usageTotal(b.usage) - usageTotal(a.usage) || cmp(key(a), key(b)));
    return desc(
      [...this.providers].map(([provider, p]) => ({
        provider,
        usage: p.usage,
        calls: p.calls,
        models: desc(
          [...p.models].map(([model, m]) => ({ model, usage: m.usage, calls: m.calls })),
          (m) => m.model,
        ),
        users: desc(
          [...p.users].map(([userId, usage]) => ({ userId, name: nameOf(userId), usage })),
          (u) => u.userId,
        ),
      })),
      (p) => p.provider,
    );
  }
}

function turnsOf(raw: string | undefined, warnings: string[]): number | null {
  if (!raw) return null;
  if (/^\d+$/.test(raw) && Number(raw) > 0) return Number(raw);
  warnings.push(`turns=${raw} ignored: not a count of turns`);
  return null;
}

function sinceSeq(raw: string | undefined, warnings: string[]): number | null {
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (!Number.isNaN(Date.parse(raw))) {
    warnings.push(
      `since=${raw} ignored: the store keeps a logical clock only; pass a seq (events after it count)`,
    );
    return null;
  }
  warnings.push(`since=${raw} ignored: not a seq`);
  return null;
}

function bucket(buckets: Map<number, UsageTurnBucket>, turn: number, u: Usage): void {
  const from = Math.max(1, Math.floor((turn - 1) / TURN_BUCKET) * TURN_BUCKET + 1);
  const b = buckets.get(from) ?? {
    from,
    to: from + TURN_BUCKET - 1,
    usage: { ...ZERO_USAGE },
    calls: 0,
  };
  b.usage = addUsage(b.usage, u);
  b.calls += 1;
  buckets.set(from, b);
}

function addBucket(
  buckets: Map<number, UsageTurnBucket>,
  from: number,
  u: Usage,
  calls: number,
): void {
  const b = buckets.get(from) ?? {
    from,
    to: from + TURN_BUCKET - 1,
    usage: { ...ZERO_USAGE },
    calls: 0,
  };
  b.usage = addUsage(b.usage, u);
  b.calls += calls;
  buckets.set(from, b);
}

/**
 * The ledgers a report reads: the ones in scope. A project the registry knows is in scope when
 * the workspace, team and project asked for are its own; one it does not know only when none
 * of the three was asked for. An open project is read in memory; one that is not is folded
 * from the store once and kept until its seq moves.
 */
function loadLedgers(src: UsageSource, q: UsageQuery): Map<string, ProjectState> {
  const out = new Map<string, ProjectState>();
  const inScope = (id: string): boolean => {
    if (q.project && q.project !== id) return false;
    if (!q.org && !q.team) return true;
    const ref = src.orgs.project(id);
    if (!ref) return false;
    return (!q.org || ref.orgId === q.org) && (!q.team || ref.teamId === q.team);
  };
  for (const [id, host] of src.projects) if (inScope(id)) out.set(id, host.state());
  const store = src.store ?? new FileStore(src.root);
  for (const id of store.listLogs("ledger")) {
    if (out.has(id) || !inScope(id)) continue;
    const seq = src.ledgerSeq?.(id) ?? null;
    const held = seq === null ? undefined : src.cache?.ledgers.get(id);
    if (held && held.seq === seq) {
      out.set(id, held.state);
      continue;
    }
    try {
      const data = store.readLog("ledger", id) as SerializedLedger | null;
      if (src.cache) src.cache.lastRead.ledgers += 1;
      if (!data) continue;
      const state = Project.fromSerialized(data).state();
      out.set(id, state);
      if (seq !== null && state.seq === seq) src.cache?.ledgers.set(id, { seq, state });
    } catch {
      // an unreadable ledger contributes nothing
    }
  }
  return out;
}

/**
 * The chat logs a report reads: the one organisation asked for, else every one. Live hosts
 * first, then the ones only in the store.
 */
function loadChats(
  src: UsageSource,
  only?: string,
): Map<string, { events: ChatEvent[]; state: ChatState }> {
  const out = new Map<string, { events: ChatEvent[]; state: ChatState }>();
  for (const [orgId, host] of src.chats ?? [])
    if (!only || only === orgId)
      out.set(orgId, { events: host.chat.events(), state: host.state() });
  const store = src.store ?? new FileStore(src.root);
  for (const orgId of only ? [only] : store.listLogs("chat")) {
    if (out.has(orgId)) continue;
    try {
      const data = store.readLog("chat", orgId) as SerializedChat | null;
      if (!data) continue;
      const chat = Chat.fromSerialized(data);
      out.set(orgId, { events: chat.events(), state: chat.state() });
    } catch {
      // an unreadable chat log contributes nothing
    }
  }
  return out;
}

/**
 * One row per person whose models spoke in a council: every `council.said` after `since`,
 * attributed to the member's owner or, for a shared agent, the convener; filtered by the
 * group's scope (its project, or its team) and the chat's organisation.
 */
function councilRows(
  src: UsageSource,
  q: UsageQuery,
  since: number | null,
  ledgers: Map<string, ProjectState>,
  spend: ProviderSpend,
): UsageCouncilRow[] {
  const rows = new Map<string, UsageCouncilRow & { ids: Set<string> }>();
  for (const [orgId, { events, state }] of loadChats(src, q.org)) {
    if (q.org && q.org !== orgId) continue;
    for (const e of events) {
      if (e.kind !== "council.said") continue;
      if (since !== null && e.seq <= since) continue;
      const council = state.councils[e.payload.councilId];
      if (!council) continue;
      const scope = state.groups[council.groupId]?.scope ?? {};
      const projectId = scope.projectId ?? null;
      const teamId =
        scope.teamId ?? (projectId ? (src.orgs.project(projectId)?.teamId ?? null) : null);
      if (q.project && q.project !== projectId) continue;
      if (q.team && q.team !== teamId) continue;
      const userId = e.payload.member.userId ?? council.by;
      if (q.user && q.user !== userId) continue;
      const row = rows.get(userId) ?? {
        userId,
        name: nameOfUser(src, ledgers, projectId ?? "", userId),
        councils: 0,
        usage: { ...ZERO_USAGE },
        ids: new Set<string>(),
      };
      row.usage = addUsage(row.usage, e.payload.usage);
      spend.add(
        providerOfCall(e.payload.provider, e.payload.model),
        e.payload.model ?? "",
        userId,
        e.payload.usage,
      );
      row.ids.add(council.id);
      row.councils = row.ids.size;
      rows.set(userId, row);
    }
  }
  return [...rows.values()].map(({ ids: _ids, ...row }) => row);
}

function nameOfUser(
  src: UsageSource,
  ledgers: Map<string, ProjectState>,
  projectId: string,
  userId: string,
): string {
  return (
    src.orgs.user(userId)?.name ??
    ledgers.get(projectId)?.members[userId]?.name ??
    [...ledgers.values()].find((l) => l.members[userId])?.members[userId]?.name ??
    userId
  );
}

function nameOfProject(
  src: UsageSource,
  ledgers: Map<string, ProjectState>,
  projectId: string,
): string {
  return src.orgs.project(projectId)?.name ?? ledgers.get(projectId)?.name ?? projectId;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
