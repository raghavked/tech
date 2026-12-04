/**
 * Governance (docs/26_governance.md): what a workspace can show an auditor, kept in one place.
 *
 * - The audit trail: rows derived from the session logs and the chat log (audit.ts), with the
 *   few things a log does not hold kept in the store: the wall-clock time of every agent turn
 *   and council answer (a log's own clock is logical) in the document `audit`, and the rows
 *   that have no log of their own (a desk answer, a skill draft, a guard screen, an export, a
 *   delete, an admin's act, the emptied rows of a deleted session) in `audit-rows.<org>.<n>`:
 *   documents of 500 rows each, added to and never dropped, so the trail has no cap and one
 *   more row rewrites one small document. They are read a document at a time as a question
 *   needs them and a bounded few are kept in memory (auditRows.ts); a page of the trail is
 *   picked out of the stream of rows without holding the stream (`queryPage`).
 * - Spend caps: `policy.spend[orgId]`, enforced before every model call (models.ts calls
 *   `admit` and `record`). The totals of the day and the month are running counters per
 *   workspace, person, provider, team and project, rebuilt from the audit rows the first time
 *   they are needed, each with an estimated cost where the model's price is known (prices.ts).
 * - Retention: `policy.retention[orgId]`, a sweep that deletes session logs past their time,
 *   and an admin's delete of one session. Either leaves the audit row, emptied.
 * - Legal hold: `policy.hold[orgId]`, on the workspace or on a project. Nothing under a hold
 *   is deleted, by the sweep or by an admin, until the hold is lifted.
 *
 * Days and months are UTC, as the glance's "tokens today" is.
 */

import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import type { ChatEvent, SerializedChat } from "@henosis/chat";
import { Chat } from "@henosis/chat";
import { compactTokens, type SerializedLog, Session } from "@henosis/kernel";
import { type SessionEvent, type Usage, usageTotal } from "@henosis/protocol";
import {
  type AuditKind,
  type AuditQuery,
  type AuditRow,
  blankRow,
  councilRows,
  emptiedRow,
  matches,
  sessionRows,
  sortRows,
  withholdRow,
} from "./audit.js";
import {
  FirstRows,
  indexCount,
  indexMayMatch,
  indexRows,
  type RowsIndex,
  RowsKept,
} from "./auditIndex.js";
import { AUDIT_ROWS_CHUNK, AUDIT_ROWS_DOC, AUDIT_ROWS_PREFIX, RecordedRows } from "./auditRows.js";
import type { ChatHost } from "./chatHost.js";
import { dayOf } from "./glance.js";
import type { ModelMeter, ModelUse } from "./models.js";
import { POLICY_DOC } from "./network.js";
import type { NotificationInput } from "./notify.js";
import type { OrgRegistry } from "./orgs.js";
import { PriceTable } from "./prices.js";
import type { SessionPrivacy } from "./privacy.js";
import type { ProjectHost } from "./projectHost.js";
import { readBlob, sessionDir } from "./storage.js";
import type { LiveStore } from "./store/index.js";

/** The clock: when each turn started, when each session last moved, which notices were sent. */
export const AUDIT_DOC = "audit";
/** The rows that have no log of their own, and the rows kept of deleted sessions. */
export { AUDIT_ROWS_CHUNK, AUDIT_ROWS_DOC, AUDIT_ROWS_PREFIX };

/** The clock is written at most this often while events arrive; the rows, as they are recorded. */
const CLOCK_WRITE_MS = 1000;
/** The retention sweep looks at the settings at most this often, however many requests ask. */
const SWEEP_LOOK_MS = 60_000;
/** The deepest a page of the trail may begin: past it, narrow the filter or export. */
export const AUDIT_WINDOW_MAX = 20_000;
/** The part of a row document's name that stands for the workspace: its id, or a hash of one that is no name. */
const rowsKey = (orgId: string): string =>
  /^[a-zA-Z0-9_-]{1,40}$/.test(orgId)
    ? orgId
    : createHash("sha256").update(orgId).digest("hex").slice(0, 24);
/** How often the retention sweep looks at a workspace. */
export const RETENTION_SWEEP_MS = 60 * 60 * 1000;
export const DAY_MS = 86_400_000;
/** The share of a cap at which the person and the admins are told once. */
export const SPEND_WARN = 0.8;
/** The longest and shortest retention a workspace can set, in days. */
export const MAX_RETENTION_DAYS = 3650;

export interface Cap {
  /** Tokens (in + out) per UTC day; null for no limit. */
  day: number | null;
  /** Tokens per UTC month; null for no limit. */
  month: number | null;
}

export interface SpendPolicy {
  workspace: Cap;
  /** What every person gets unless `people` names them. */
  person: Cap;
  people: Record<string, Cap>;
  /** Per provider (`anthropic`, `openai`, `google`, `custom`, `demo`). */
  providers: Record<string, Cap>;
  /** Per team, by team id: what every session in the team's projects spends together. */
  teams: Record<string, Cap>;
  /** Per project, by project id. */
  projects: Record<string, Cap>;
  /**
   * The same limits typed as money: US dollars of estimated cost at list price per UTC day
   * and month, for the same scopes. Held beside the token limits or in place of them; absent
   * while none is set. Tokens of a model that has no known price cost nothing here, so a
   * money limit does not hold them.
   */
  money?: MoneyCaps;
  /** An admin's rule: a money limit needs a token limit of the same scope and period beside it. */
  tokensToo?: true;
}

/** Limits in estimated US dollars, by the scopes token limits have. */
export interface MoneyCaps {
  workspace: Cap;
  person: Cap;
  people: Record<string, Cap>;
  providers: Record<string, Cap>;
  teams: Record<string, Cap>;
  projects: Record<string, Cap>;
}

export const NO_CAP: Cap = { day: null, month: null };
export const NO_SPEND_POLICY: SpendPolicy = {
  workspace: NO_CAP,
  person: NO_CAP,
  people: {},
  providers: {},
  teams: {},
  projects: {},
};
/** The parts of the limits a request may set; anything else in it is refused by name. */
export const SPEND_KEYS = [
  "workspace",
  "person",
  "people",
  "providers",
  "teams",
  "projects",
] as const;
/** The largest money limit, in dollars: past it a number is a typing mistake. */
export const MAX_MONEY_LIMIT = 1_000_000_000;

/** A legal hold: who placed it, when, and the reason they gave. */
export interface HoldMark {
  by: string;
  byName: string;
  at: number;
  reason: string;
}

/** The holds of a workspace: one on all of it, and one per project. */
export interface HoldView {
  workspace: HoldMark | null;
  projects: { id: string; name: string; hold: HoldMark }[];
  canManage: boolean;
  /** Sessions the holds keep, whatever retention says. */
  sessions: number;
}

/** What the limit suggested to a workspace that has none is made of. */
export const SUGGESTED_TOKENS_PER_PERSON_MONTH = 2_000_000;
export const SUGGESTED_MIN_WORKSPACE_MONTH = 5_000_000;

export interface RetentionPolicy {
  /** Keep a session this many days after its last event; null keeps everything. */
  days: number | null;
}

/** What a model call is for and whose it is (models.ts `ModelUse`). */
export type Attribution = ModelUse;

/** A model call the workspace's limits refused; the message is the sentence the stream shows. */
export class SpendLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpendLimitError";
  }
}

export class GovernanceError extends Error {
  constructor(
    readonly code: "invalid" | "forbidden" | "not_found" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "GovernanceError";
  }
}

interface OrgAudit {
  /** Wall clock of a turn's start, by session, then `<branch>#<turn>`. */
  stamps: Record<string, Record<string, number>>;
  /** Wall clock of a session's last event. */
  seen: Record<string, number>;
  /** Wall clock of a `council.said`, by its seq in the chat log. */
  council: Record<string, number>;
  /** Notices already sent, by `<period>|<scope>|<level>`. */
  marks: Record<string, number>;
  sweptAt: number;
}

/** Tokens, and the estimated dollars of the part of them whose model has a known price. */
interface Tally {
  tokens: number;
  usd: number;
}

interface Bucket {
  /** Tokens whose model has no known price, by `provider/model`: no money limit holds these. */
  unpriced: Map<string, number>;
  total: number;
  users: Map<string, number>;
  providers: Map<string, number>;
  teams: Map<string, number>;
  projects: Map<string, number>;
  /** Estimated cost, by the same keys (`*` is the workspace). */
  usd: Map<string, number>;
  /** Tokens whose model had a price, and the estimated dollars they cost. */
  priced: Tally;
  /** The oldest price date used; the estimate is no fresher than this. */
  asOf: string | null;
}

interface Counters {
  day: string;
  month: string;
  d: Bucket;
  m: Bucket;
}

export interface GovernanceDeps {
  store: LiveStore;
  root: string;
  orgs: OrgRegistry;
  projects: Map<string, ProjectHost>;
  chats: Map<string, ChatHost>;
  privacy: SessionPrivacy;
  nameOf: (userId: string) => string;
  notify: (userId: string, input: NotificationInput) => void;
  /** Close a session wherever it is open (its host, its sockets, its notifications). */
  removeSession: (projectId: string, sessionId: string) => void;
  /** What models cost, for the estimate beside tokens; the list prices when absent. */
  prices?: PriceTable | undefined;
  /** Documents of recorded audit rows kept in memory at once (auditRows.ts); 16 when absent. */
  rowsWindow?: number | undefined;
  /** Rows derived from session logs kept in memory at once (auditIndex.ts); 2,000 when absent. */
  sessionRowsKept?: number | undefined;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
}

/** What Settings shows of one cap: the limit and what the period has used against it. */
export interface CapUse {
  limit: number | null;
  used: number;
  /** Estimated US dollars of `used` at list price; null when none of it has a known price. */
  cost: number | null;
  /** The limit in estimated US dollars at list price, where one is set. */
  limitUsd?: number;
}

/** What the estimate rests on, so the page can say so. */
export interface SpendEstimate {
  /** US dollars per million tokens this month, over the tokens that have a price; null when none has. */
  rate: number | null;
  /** The oldest price date in the estimate. */
  asOf: string | null;
  /** This month's tokens with a known price, and without. */
  priced: number;
  unpriced: number;
  /**
   * For an admin, where there are any: the models used this month that have no known price,
   * with their tokens. They count by tokens only; a money limit does not hold them.
   */
  unpricedModels?: { provider: string; model: string; tokens: number }[];
}

export interface SpendView {
  policy: SpendPolicy;
  canManage: boolean;
  day: string;
  month: string;
  workspace: { day: CapUse; month: CapUse };
  /** The asker's own use against their own limit. */
  mine: { day: CapUse; month: CapUse };
  /**
   * For an admin: a page of the people of the workspace, the heaviest spenders of the month
   * first, filtered by name or id when `q` was given. `peopleTotal` is everyone, and
   * `peopleMatched` those the filter kept.
   */
  people: SpendPerson[];
  peopleTotal: number;
  peopleMatched: number;
  peopleOffset: number;
  peopleNext: number | null;
  /**
   * For an admin: the people at or near a limit of theirs (80 % and up), the ones at it
   * first, whatever page they are on. The first `SPEND_WATCH_MAX`; `watchTotal` is all.
   */
  watch: SpendPerson[];
  watchTotal: number;
  /** For an admin: the people with a money limit of their own, so the page can name each. */
  moneyPeople: SpendPerson[];
  providers: { provider: string; day: CapUse; month: CapUse }[];
  /** For an admin: every team, and the projects that spent this month or have a limit. */
  teams: { id: string; name: string; day: CapUse; month: CapUse }[];
  projects: { id: string; name: string; teamId: string; day: CapUse; month: CapUse }[];
  estimate: SpendEstimate;
  /** True while no limit of any kind is set: no model call is refused for spend. */
  unset: boolean;
  /** For an admin of a workspace with no limit: one to start from. */
  suggested: { workspaceMonth: number; cost: number | null } | null;
}

export interface SpendPerson {
  id: string;
  name: string;
  day: CapUse;
  month: CapUse;
  own: boolean;
}

/** Which page of the people a spend view carries. */
export interface SpendPeoplePage {
  q?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

/** People on one page of the spend view, the most one request may ask for, and the most watched people listed. */
export const SPEND_PEOPLE_PAGE = 25;
export const SPEND_PEOPLE_PAGE_MAX = 200;
export const SPEND_WATCH_MAX = 50;

export interface RetentionView {
  days: number | null;
  canManage: boolean;
  /** When the sweep next looks at this workspace; null when retention is off. */
  nextSweepAt: number | null;
  sessions: number;
  /** Sessions past their time that the next sweep deletes. */
  due: number;
  /** Sessions past their time that are kept because something in them still waits. */
  exempt: number;
  /** Sessions past their time that a legal hold keeps. */
  held: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const emptyBucket = (): Bucket => ({
  unpriced: new Map(),
  total: 0,
  users: new Map(),
  providers: new Map(),
  teams: new Map(),
  projects: new Map(),
  usd: new Map(),
  priced: { tokens: 0, usd: 0 },
  asOf: null,
});

function capOf(v: unknown): Cap {
  const n = (x: unknown) =>
    typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.floor(x) : null;
  return isRecord(v) ? { day: n(v.day), month: n(v.month) } : { ...NO_CAP };
}

const hasCap = (c: Cap) => c.day !== null || c.month !== null;

/** A money cap: dollars to the cent, or null. */
function moneyCapOf(v: unknown): Cap {
  const n = (x: unknown) =>
    typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.round(x * 100) / 100 : null;
  return isRecord(v) ? { day: n(v.day), month: n(v.month) } : { ...NO_CAP };
}

function capsOf(
  raw: Record<string, unknown>,
  one: (v: unknown) => Cap,
): Omit<SpendPolicy, "money" | "tokensToo"> {
  const map = (v: unknown): Record<string, Cap> => {
    const out: Record<string, Cap> = {};
    if (!isRecord(v)) return out;
    for (const [k, c] of Object.entries(v).slice(0, 5000)) {
      const cap = one(c);
      if (k && k.length <= 128 && hasCap(cap)) out[k] = cap;
    }
    return out;
  };
  return {
    workspace: one(raw.workspace),
    person: one(raw.person),
    people: map(raw.people),
    providers: map(raw.providers),
    teams: map(raw.teams),
    projects: map(raw.projects),
  };
}

const capsUnset = (p: Omit<SpendPolicy, "money" | "tokensToo">): boolean =>
  !hasCap(p.workspace) &&
  !hasCap(p.person) &&
  [p.people, p.providers, p.teams, p.projects].every((m) => Object.keys(m).length === 0);

export function normalizeSpend(raw: unknown): SpendPolicy {
  if (!isRecord(raw))
    return {
      workspace: { ...NO_CAP },
      person: { ...NO_CAP },
      people: {},
      providers: {},
      teams: {},
      projects: {},
    };
  const money = isRecord(raw.money) ? capsOf(raw.money, moneyCapOf) : null;
  return {
    ...capsOf(raw, capOf),
    // Kept only while it says something, so a policy with no money limit reads as it always did.
    ...(money && !capsUnset(money) ? { money } : {}),
    ...(raw.tokensToo === true ? { tokensToo: true as const } : {}),
  };
}

/** Whether a policy limits anything at all, in tokens or in money. */
export function spendUnset(p: SpendPolicy): boolean {
  return capsUnset(p) && (!p.money || capsUnset(p.money));
}

/**
 * Where a money limit stands with no token limit beside it, as a sentence; null when every
 * money limit has one. A person's own money limit is covered by their own token limit or by
 * the one everyone has.
 */
export function moneyWithoutTokens(
  p: SpendPolicy,
  nameOf: (kind: "person" | "provider" | "team" | "project", id: string) => string,
): string | null {
  const m = p.money;
  if (!m) return null;
  const lacks = (money: Cap, tokens: Cap): "day" | "month" | null =>
    money.day !== null && tokens.day === null
      ? "day"
      : money.month !== null && tokens.month === null
        ? "month"
        : null;
  const say = (what: string, period: "day" | "month") =>
    `${what} has a money limit for the ${period} and no token limit for it. Set the token limit, or stop requiring one.`;
  const w = lacks(m.workspace, p.workspace);
  if (w) return say("The workspace", w);
  const e = lacks(m.person, p.person);
  if (e) return say("Every person", e);
  for (const [id, cap] of Object.entries(m.people)) {
    const own = p.people[id];
    const period = lacks(cap, {
      day: own?.day ?? p.person.day,
      month: own?.month ?? p.person.month,
    });
    if (period) return say(nameOf("person", id), period);
  }
  const groups = [
    ["provider", m.providers, p.providers],
    ["team", m.teams, p.teams],
    ["project", m.projects, p.projects],
  ] as const;
  for (const [kind, money, tokens] of groups)
    for (const [id, cap] of Object.entries(money)) {
      const period = lacks(cap, tokens[id] ?? NO_CAP);
      if (period) return say(nameOf(kind, id), period);
    }
  return null;
}

/** "$12.40", "$0.03", "$1,250": an estimate as a sentence says it. */
export function usdText(n: number): string {
  if (n > 0 && n < 0.01) return "under $0.01";
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: n >= 100 ? 0 : 2,
    maximumFractionDigits: n >= 100 ? 0 : 2,
  })}`;
}

/** "2M", "150k": a limit as a sentence says it. */
export const tokensText = (n: number): string => compactTokens(n);

export interface SessionRef {
  projectId: string;
  sessionId: string;
  live: Session | null;
}

export class Governance {
  private file: Record<string, OrgAudit> = {};
  private readonly counters = new Map<string, Counters>();
  /** The derived rows of the sessions read last, a bounded few (auditIndex.ts). */
  private readonly cache: RowsKept;
  /** What is kept of every session's rows in their place: a few figures each. */
  private readonly index = new Map<string, RowsIndex>();
  private counter = 0;
  /**
   * Recorded rows and the emptied rows of deleted sessions, in the order they were recorded:
   * read from their documents as they are needed, a bounded few in memory (auditRows.ts).
   */
  private readonly rows: RecordedRows;

  constructor(private readonly deps: GovernanceDeps) {
    this.prices = deps.prices ?? new PriceTable();
    this.rows = new RecordedRows(deps.store, rowsKey, deps.rowsWindow);
    this.cache = new RowsKept(deps.sessionRowsKept);
    this.reload();
  }

  /** How many derived rows of how many sessions are in memory, and how many sessions are indexed. */
  sessionRowsHeld(): { rows: number; sessions: number; indexed: number } {
    return { rows: this.cache.rows, sessions: this.cache.sessions, indexed: this.index.size };
  }

  /** How many documents of recorded rows are in memory, and how many were read from the store. */
  rowsHeld(): { documents: number; reads: number } {
    return { documents: this.rows.inMemory, reads: this.rows.reads };
  }

  now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Read the document again (another process of a shared store wrote it). */
  reload(): void {
    // What this process clocked and has not written yet is written first, never dropped.
    this.flush();
    const doc = this.deps.store.readDoc(AUDIT_DOC);
    const orgs = isRecord(doc) && isRecord(doc.orgs) ? doc.orgs : {};
    // Rows from before they were kept in documents of their own: taken in below, once.
    const rowsDoc = this.deps.store.readDoc(AUDIT_ROWS_DOC);
    const rowsOf = isRecord(rowsDoc) && isRecord(rowsDoc.orgs) ? rowsDoc.orgs : {};
    this.rows.reset();
    const file: Record<string, OrgAudit> = {};
    const nums = (v: unknown): Record<string, number> => {
      const out: Record<string, number> = {};
      if (isRecord(v))
        for (const [k, n] of Object.entries(v)) if (typeof n === "number") out[k] = n;
      return out;
    };
    const legacy = new Map<string, AuditRow[]>();
    for (const orgId of new Set([...Object.keys(orgs), ...Object.keys(rowsOf)])) {
      const raw = isRecord(orgs[orgId]) ? (orgs[orgId] as Record<string, unknown>) : {};
      const kept = isRecord(rowsOf[orgId]) ? (rowsOf[orgId] as Record<string, unknown>) : {};
      const old = [
        ...(Array.isArray(kept.rows) ? (kept.rows as AuditRow[]) : []),
        ...(Array.isArray(kept.kept) ? (kept.kept as AuditRow[]) : []),
      ];
      if (old.length) legacy.set(orgId, old);
      const stamps: Record<string, Record<string, number>> = {};
      if (isRecord(raw.stamps))
        for (const [id, v] of Object.entries(raw.stamps)) stamps[id] = nums(v);
      file[orgId] = {
        stamps,
        seen: nums(raw.seen),
        council: nums(raw.council),
        marks: nums(raw.marks),
        sweptAt: typeof raw.sweptAt === "number" ? raw.sweptAt : 0,
      };
    }
    this.file = file;
    this.counters.clear();
    // The old document's rows move to documents of their own, then leave it: nothing is in both.
    if (legacy.size) {
      try {
        // A workspace that already has documents of its own was moved before (the move was
        // cut short after writing them): its old rows are not written a second time.
        for (const [orgId, old] of legacy)
          if (this.rows.count(orgId) === 0) this.rows.append(orgId, old);
        this.deps.store.writeDoc(AUDIT_ROWS_DOC, { orgs: {}, moved: true });
      } catch (err) {
        this.deps.log?.(
          `audit: rows not moved: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private org(orgId: string): OrgAudit {
    let o = this.file[orgId];
    if (!o) {
      o = { stamps: {}, seen: {}, council: {}, marks: {}, sweptAt: 0 };
      this.file[orgId] = o;
    }
    return o;
  }

  private write(name: string, pick: (o: OrgAudit) => unknown): void {
    try {
      const orgs: Record<string, unknown> = {};
      for (const [orgId, o] of Object.entries(this.file)) orgs[orgId] = pick(o);
      this.deps.store.writeDoc(name, { orgs });
    } catch (err) {
      this.deps.log?.(`audit: not written: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The clock, now: turn times, last events, notices sent, the last sweep. */
  private persistClock(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.dirty = false;
    this.write(AUDIT_DOC, ({ stamps, seen, council, marks, sweptAt }) => ({
      stamps,
      seen,
      council,
      marks,
      sweptAt,
    }));
  }

  /** Add recorded rows; a store that refuses is said in the log, as every write here is. */
  private append(orgId: string, rows: AuditRow[]): void {
    try {
      this.rows.append(orgId, rows);
    } catch (err) {
      this.deps.log?.(`audit: not written: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** How many rows a workspace has recorded (the runs and acts with no log of their own). */
  recorded(orgId: string): number {
    return this.rows.count(orgId);
  }

  /** An event moved the clock: it is written within a moment, once for a burst of events. */
  private touch(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, CLOCK_WRITE_MS);
    this.timer.unref?.();
  }

  /** Write what the last events left unwritten (also called as the server closes). */
  flush(): void {
    if (this.dirty) this.persistClock();
  }
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  private lookedAt = 0;

  // ---- what the logs do not hold: when ---------------------------------------------------

  /**
   * Every session event passes here: a turn's start is clocked, and the session's last event.
   * Someone opening a session and closing it again writes a join and a leave; neither is
   * work, and neither moves the clock retention counts from. A session that has no time yet
   * takes one from whatever event comes first.
   */
  onSessionEvent(orgId: string, sessionId: string, e: SessionEvent): void {
    const o = this.org(orgId);
    const now = this.now();
    const looking = e.kind === "participant.joined" || e.kind === "participant.left";
    if (looking && o.seen[sessionId] !== undefined) return;
    o.seen[sessionId] = now;
    if (e.kind === "agent.turn.started") {
      const own = o.stamps[sessionId] ?? {};
      o.stamps[sessionId] = own;
      own[`${e.branch}#${e.payload.turn}`] = now;
    }
    this.touch();
  }

  onChatEvent(orgId: string, e: ChatEvent): void {
    if (e.kind !== "council.said") return;
    this.org(orgId).council[String(e.seq)] = this.now();
    this.touch();
  }

  // ---- the rows ---------------------------------------------------------------------------

  private projectIds(orgId: string): Set<string> {
    const org = this.deps.orgs.orgs.orgs.find((o) => o.id === orgId);
    return new Set(org?.teams.flatMap((t) => t.projects.map((p) => p.id)) ?? []);
  }

  /** Every session of a workspace: the ones open here, then the ones only in the store. */
  sessions(orgId: string): SessionRef[] {
    const projects = this.projectIds(orgId);
    const out: SessionRef[] = [];
    const seen = new Set<string>();
    for (const [projectId, host] of this.deps.projects) {
      if (!projects.has(projectId)) continue;
      for (const [sessionId, h] of host.hosts) {
        seen.add(sessionId);
        out.push({ projectId, sessionId, live: h.session });
      }
    }
    for (const sessionId of this.deps.store.listLogs("session")) {
      if (seen.has(sessionId)) continue;
      const projectId = this.storedProject(sessionId);
      if (projectId && projects.has(projectId)) out.push({ projectId, sessionId, live: null });
    }
    return out;
  }

  /** The project a stored session was made in; a session never moves, so it is read once. */
  private storedProject(sessionId: string): string | null {
    const known = this.homes.get(sessionId);
    if (known) return known;
    try {
      const log = this.deps.store.readLog("session", sessionId) as SerializedLog | null;
      const created = log?.events.main?.[0];
      const home = created?.kind === "session.created" ? created.payload.projectId : null;
      if (home) this.homes.set(sessionId, home);
      return home;
    } catch {
      return null;
    }
  }
  private readonly homes = new Map<string, string>();

  private load(ref: SessionRef): Session | null {
    if (ref.live) return ref.live;
    try {
      const log = this.deps.store.readLog("session", ref.sessionId) as SerializedLog | null;
      return log ? Session.fromSerialized(log) : null;
    } catch {
      return null;
    }
  }

  private blobOf(ref: SessionRef): (hash: string) => string | undefined {
    return (hash) => {
      const held = ref.live?.store.get(hash);
      if (held !== undefined) return held;
      try {
        // From the store when it keeps file contents (a database), else from the folder.
        return readBlob(this.deps.store, this.deps.root, ref.sessionId, hash, 400_000);
      } catch {
        return undefined;
      }
    };
  }

  /**
   * Where a session's log stands, as far as its rows go. A session open here is keyed by
   * where its branches stand. One only in the store cannot change while it is not open, so
   * it is keyed by its clock and not read again.
   */
  private rowsKeyOf(orgId: string, ref: SessionRef): string {
    const o = this.org(orgId);
    const stamps = Object.keys(o.stamps[ref.sessionId] ?? {}).length;
    const live = ref.live;
    return live
      ? `${live
          .branches()
          .map((b) => live.log.head(b)?.id ?? "")
          .join(",")}|${stamps}`
      : `stored|${stamps}|${o.seen[ref.sessionId] ?? 0}`;
  }

  /**
   * The rows of one session, derived from its log. The rows of the sessions read last are
   * kept (`RowsKept`, a bounded number of rows); of every other session only the figures of
   * `sessionIndex` are, so memory does not grow with the trail.
   */
  private rowsOfSession(orgId: string, ref: SessionRef): AuditRow[] {
    const key = this.rowsKeyOf(orgId, ref);
    const held = this.cache.get(ref.sessionId, key);
    if (held) return held;
    const session = this.load(ref);
    if (!session) {
      this.index.set(ref.sessionId, indexRows(key, ref.projectId, ref.sessionId, []));
      return [];
    }
    const rows = sessionRows(session, {
      orgId,
      projectId: ref.projectId,
      sessionId: ref.sessionId,
      stamps: this.org(orgId).stamps[ref.sessionId] ?? {},
      nameOf: this.deps.nameOf,
      blob: this.blobOf(ref),
    });
    this.cache.set(ref.sessionId, key, rows);
    this.index.set(ref.sessionId, indexRows(key, ref.projectId, ref.sessionId, rows));
    return rows;
  }

  /** The figures kept of a session's rows, made from the rows when the log moved since. */
  private sessionIndex(orgId: string, ref: SessionRef): RowsIndex {
    const key = this.rowsKeyOf(orgId, ref);
    const held = this.index.get(ref.sessionId);
    if (held?.key === key) return held;
    this.rowsOfSession(orgId, ref);
    return this.index.get(ref.sessionId) as RowsIndex;
  }

  private councilRowsOf(orgId: string): AuditRow[] {
    let chat: Chat | null = this.deps.chats.get(orgId)?.chat ?? null;
    if (!chat) {
      try {
        const data = this.deps.store.readLog("chat", orgId) as SerializedChat | null;
        chat = data ? Chat.fromSerialized(data) : null;
      } catch {
        chat = null;
      }
    }
    if (!chat) return [];
    const state = chat.state();
    return councilRows(chat.events(), state, {
      orgId,
      stamps: this.org(orgId).council,
      nameOf: this.deps.nameOf,
      projectOf: (groupId) => state.groups[groupId]?.scope.projectId ?? null,
    });
  }

  /**
   * Every row of a workspace, one at a time: the rows of each session's log, the council's,
   * then the recorded ones a document at a time. Nothing withheld, nothing filtered, in no
   * particular order.
   */
  *eachRow(orgId: string): Generator<AuditRow, void, undefined> {
    for (const ref of this.sessions(orgId)) yield* this.rowsOfSession(orgId, ref);
    yield* this.councilRowsOf(orgId);
    yield* this.rows.each(orgId);
  }

  /** Every row of a workspace at once; a caller that can read them one by one uses `eachRow`. */
  allRows(orgId: string): AuditRow[] {
    return [...this.eachRow(orgId)];
  }

  /** A row as one person may read it, or null when it is not theirs to read or does not match. */
  private shownTo(
    row: AuditRow,
    reader: { userId: string; admin: boolean; leads: (projectId: string) => boolean },
    q: AuditQuery,
  ): AuditRow | null {
    if (!reader.admin && !(row.projectId && reader.leads(row.projectId))) return null;
    const shown =
      row.sessionId &&
      !row.deleted &&
      this.deps.privacy.isPrivate(row.sessionId) &&
      !this.deps.privacy.reads(reader.userId, row.sessionId)
        ? withholdRow(row)
        : row;
    return matches(shown, q) ? shown : null;
  }

  /** The rows one person may read that match a question, one at a time, in no particular order. */
  private *readable(
    orgId: string,
    reader: { userId: string; admin: boolean; leads: (projectId: string) => boolean },
    q: AuditQuery,
  ): Generator<AuditRow, void, undefined> {
    for (const row of this.eachRow(orgId)) {
      const shown = this.shownTo(row, reader, q);
      if (shown) yield shown;
    }
  }

  /**
   * One page of the trail, the latest first, and how many rows the question matched in all.
   * Only the page (and what comes before it) is held. The council's rows and the recorded
   * ones are read as a stream. The sessions are taken the latest first: the rows of a
   * session are derived from its log only when one of them can be on the page, or when the
   * figures kept of it cannot say how many of its rows match; every other session is counted
   * from those figures. So a first page reads the logs of the sessions on it, whatever the
   * trail's length. `after` asks for the rows that follow that row instead of the ones at an
   * offset: how an export walks the whole trail a page at a time.
   */
  queryPage(
    orgId: string,
    reader: { userId: string; admin: boolean; leads: (projectId: string) => boolean },
    q: AuditQuery = {},
    page: { offset?: number; limit: number; after?: AuditRow | null } = { limit: 50 },
  ): { rows: AuditRow[]; total: number } {
    const offset = page.after ? 0 : Math.max(0, page.offset ?? 0);
    if (offset + page.limit > AUDIT_WINDOW_MAX)
      throw new GovernanceError(
        "invalid",
        `A page of the trail begins within its first ${AUDIT_WINDOW_MAX.toLocaleString("en-US")} rows. Narrow the filter (a person, a project, dates), or export the trail.`,
      );
    const after = page.after ?? null;
    const first = new FirstRows(offset + page.limit, after);
    const take = (row: AuditRow) => {
      const shown = this.shownTo(row, reader, q);
      if (shown) first.add(shown);
    };
    for (const row of this.councilRowsOf(orgId)) take(row);
    for (const row of this.rows.each(orgId)) take(row);
    const sessions = this.sessions(orgId)
      .map((ref) => ({ ref, index: this.sessionIndex(orgId, ref) }))
      .sort(
        (a, b) => b.index.maxAt - a.index.maxAt || (a.ref.sessionId < b.ref.sessionId ? -1 : 1),
      );
    for (const { ref, index } of sessions) {
      if (index.uniform && !reader.admin && !reader.leads(ref.projectId)) continue;
      if (!indexMayMatch(index, q, after)) continue;
      if (first.cannotKeep(index.maxAt)) {
        const n = indexCount(index, q, after);
        if (n !== null) {
          first.count(n);
          continue;
        }
      }
      for (const row of this.rowsOfSession(orgId, ref)) take(row);
    }
    return { rows: first.rows.slice(offset), total: first.total };
  }

  /**
   * The trail as one person may read it. An admin reads the workspace; a lead the projects
   * `leads` says they lead. A private session's rows are withheld unless the reader is on its
   * list: that a run happened, by whom, on what model, its tokens and its destinations stay.
   */
  query(
    orgId: string,
    reader: { userId: string; admin: boolean; leads: (projectId: string) => boolean },
    q: AuditQuery = {},
  ): AuditRow[] {
    return sortRows([...this.readable(orgId, reader, q)]);
  }

  /** Record a run or an act that has no log of its own. */
  record(
    orgId: string,
    seed: { kind: AuditKind } & Partial<Omit<AuditRow, "id" | "kind" | "orgId">>,
  ): AuditRow {
    this.org(orgId);
    const at = seed.at ?? this.now();
    this.counter += 1;
    const row = blankRow({
      ...seed,
      id: `${seed.kind}:${orgId}:${at.toString(36)}${this.counter.toString(36)}`,
      orgId,
      at,
    });
    this.append(orgId, [row]);
    return row;
  }

  /**
   * An admin's act, as a row of the trail: who did it, a short word for what (`role changed`,
   * `key connected`, `hold placed`) and one sentence that says it whole. Never a secret, a
   * key or an address: the sentence names people and things, not their contents.
   */
  recordAdmin(
    orgId: string,
    by: string | null,
    act: string,
    note: string,
    more: { projectId?: string | null; sessionId?: string | null; agent?: string } = {},
  ): AuditRow {
    return this.record(orgId, {
      kind: "admin",
      askedBy: by ? [{ id: by, name: this.deps.nameOf(by) }] : [],
      outcome: act,
      note,
      projectId: more.projectId ?? null,
      sessionId: more.sessionId ?? null,
      // An act on a session is listed by what was done, never by the session's title.
      ...(more.sessionId ? { title: note } : {}),
      agent: more.agent ?? "",
    });
  }

  /**
   * A run that was recorded when its model answered is given what only the caller knows (what
   * a desk answer read, which session a draft came from); a run no model took part in is
   * recorded here, with no tokens.
   */
  enrich(
    orgId: string,
    kind: AuditKind,
    who: string | null,
    more: Partial<Omit<AuditRow, "id" | "kind" | "orgId">>,
  ): void {
    const now = this.now();
    const n = this.rows.count(orgId);
    for (let i = n - 1; i >= 0 && i >= n - 20; i--) {
      const r = this.rows.at(orgId, i);
      if (!r) continue;
      if (r.kind !== kind || r.spender !== who || r.outcome !== "" || now - (r.at ?? 0) > 120_000)
        continue;
      try {
        this.rows.replace(orgId, i, { ...r, ...more, outcome: more.outcome || "answered" });
      } catch (err) {
        this.deps.log?.(`audit: not written: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    this.record(orgId, {
      kind,
      spender: who,
      askedBy: who ? [{ id: who, name: this.deps.nameOf(who) }] : [],
      ...more,
      outcome: more.outcome || "answered",
    });
  }

  // ---- verify -----------------------------------------------------------------------------

  /** Recompute a session's hash chain; null when the workspace has no session of that id. */
  verify(
    orgId: string,
    sessionId: string,
  ): {
    sessionId: string;
    ok: boolean;
    events: number;
    branches: number;
    problem: { branch: string; seq: number; reason: string } | null;
  } | null {
    const ref = this.sessions(orgId).find((r) => r.sessionId === sessionId);
    const session = ref ? this.load(ref) : null;
    if (!session) return null;
    const result = session.log.verify();
    const branches = session.branches();
    return {
      sessionId,
      ok: result.ok,
      events: branches.reduce((n, b) => n + session.log.ownEvents(b).length, 0),
      branches: branches.length,
      problem: result.ok ? null : { branch: result.branch, seq: result.seq, reason: result.reason },
    };
  }

  // ---- spend caps --------------------------------------------------------------------------

  private policyField(field: "spend" | "retention" | "hold", orgId: string): unknown {
    const doc = this.deps.store.readDoc(POLICY_DOC);
    const all = isRecord(doc) ? doc[field] : undefined;
    return isRecord(all) ? all[orgId] : undefined;
  }

  /** Write one of this module's fields for one workspace; every other part of the document stays. */
  private writeField(field: "spend" | "retention" | "hold", orgId: string, value: unknown): void {
    const raw = this.deps.store.readDoc(POLICY_DOC);
    const doc = isRecord(raw) ? raw : {};
    const own = isRecord(doc[field]) ? { ...(doc[field] as Record<string, unknown>) } : {};
    own[orgId] = value;
    this.deps.store.writeDoc(POLICY_DOC, { ...doc, [field]: own });
  }

  spendPolicy(orgId: string): SpendPolicy {
    return normalizeSpend(this.policyField("spend", orgId));
  }

  /** Set the caps; a number is tokens, null or 0 lifts the limit. A body that is not caps is refused. */
  setSpend(orgId: string, raw: unknown): SpendPolicy {
    if (!isRecord(raw)) throw new GovernanceError("invalid", "Send the limits as an object.");
    // A key the server does not know is refused by name, never dropped: a limit somebody
    // believes they set and did not is worse than a refusal.
    const known: readonly string[] = SPEND_KEYS;
    for (const key of Object.keys(raw))
      if (!known.includes(key) && key !== "money" && key !== "tokensToo" && key !== "peopleChanges")
        throw new GovernanceError(
          "invalid",
          `"${key}" is not a spend limit. A request can set ${SPEND_KEYS.slice(0, -1).join(", ")} and ${SPEND_KEYS[SPEND_KEYS.length - 1]} in tokens, the same under money in dollars, and tokensToo.`,
        );
    if (raw.tokensToo !== undefined && typeof raw.tokensToo !== "boolean")
      throw new GovernanceError("invalid", "tokensToo is true or false.");
    if (raw.money !== undefined && raw.money !== null && !isRecord(raw.money))
      throw new GovernanceError("invalid", "Send the money limits as an object.");
    const org = this.deps.orgs.orgs.orgs.find((o) => o.id === orgId);
    const teamIds = new Set(org?.teams.map((t) => t.id) ?? []);
    const projectIds = this.projectIds(orgId);
    /** One set of limits, in tokens or in dollars: the same shape, the same refusals. */
    const checkCaps = (caps: Record<string, unknown>, unit: "tokens" | "dollars") => {
      const most = unit === "tokens" ? 1e15 : MAX_MONEY_LIMIT;
      const what = unit === "tokens" ? "a number of tokens" : "a number of dollars";
      const bad = (v: unknown): boolean =>
        v !== undefined &&
        v !== null &&
        !(typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= most);
      const check = (c: unknown) => {
        if (c === undefined || c === null) return;
        if (!isRecord(c) || bad(c.day) || bad(c.month))
          throw new GovernanceError("invalid", `A limit is ${what}, or empty for no limit.`);
        for (const key of Object.keys(c))
          if (key !== "day" && key !== "month")
            throw new GovernanceError(
              "invalid",
              `"${key}" is not part of a limit. A limit has day and month, each ${what}.`,
            );
      };
      for (const key of Object.keys(caps))
        if (unit === "dollars" && !known.includes(key))
          throw new GovernanceError(
            "invalid",
            `"${key}" is not a money limit. Money limits are set for ${SPEND_KEYS.join(", ")}.`,
          );
      check(caps.workspace);
      check(caps.person);
      for (const group of [caps.people, caps.providers, caps.teams, caps.projects]) {
        if (group === undefined || group === null) continue;
        if (!isRecord(group))
          throw new GovernanceError(
            "invalid",
            "Limits per person, provider, team and project are objects, by id.",
          );
        for (const c of Object.values(group)) check(c);
      }
      // A limit on a team or a project that is not this workspace's would limit nothing.
      for (const id of Object.keys(isRecord(caps.teams) ? caps.teams : {}))
        if (!teamIds.has(id))
          throw new GovernanceError("invalid", `There is no team ${id} in this workspace.`);
      for (const id of Object.keys(isRecord(caps.projects) ? caps.projects : {}))
        if (!projectIds.has(id))
          throw new GovernanceError("invalid", `There is no project ${id} in this workspace.`);
    };
    checkCaps(raw, "tokens");
    if (isRecord(raw.money)) checkCaps(raw.money, "dollars");
    // `peopleChanges` sets or lifts the limits of the people it names and leaves every other
    // person's as it is: what a page that shows some of the people sends. `people` still
    // replaces them all.
    const { peopleChanges, ...rest } = raw;
    if (peopleChanges !== undefined) {
      if (!isRecord(peopleChanges))
        throw new GovernanceError("invalid", "peopleChanges is an object of limits by person.");
      if (raw.people !== undefined)
        throw new GovernanceError(
          "invalid",
          "Send people (every person's limit) or peopleChanges (some of them), not both.",
        );
      checkCaps({ people: peopleChanges }, "tokens");
    }
    const was = this.spendPolicy(orgId);
    const next = normalizeSpend({
      ...was,
      ...rest,
      ...(isRecord(peopleChanges) ? { people: { ...was.people, ...peopleChanges } } : {}),
      // A request that names some money limits leaves the other money limits as they are.
      money:
        raw.money === null ? null : { ...was.money, ...(isRecord(raw.money) ? raw.money : {}) },
      tokensToo: raw.tokensToo === undefined ? was.tokensToo === true : raw.tokensToo,
    });
    if (next.tokensToo) {
      const lacking = moneyWithoutTokens(next, (kind, id) =>
        kind === "person"
          ? this.deps.nameOf(id)
          : kind === "team"
            ? `The ${this.deps.orgs.team(id)?.team.name ?? id} team`
            : kind === "project"
              ? `The project ${this.deps.orgs.project(id)?.name ?? id}`
              : providerLabel(id),
      );
      if (lacking)
        throw new GovernanceError(
          "invalid",
          `This workspace requires a token limit beside every money limit. ${lacking}`,
        );
    }
    this.writeField("spend", orgId, next);
    return next;
  }

  private countersFor(orgId: string): Counters {
    const day = dayOf(this.now());
    const month = day.slice(0, 7);
    let c = this.counters.get(orgId);
    if (!c) {
      // Rebuilt from the logs: every row of this month that has a time and tokens.
      c = { day, month, d: emptyBucket(), m: emptyBucket() };
      for (const r of this.eachRow(orgId)) {
        if (r.at === null || r.tokens <= 0) continue;
        const rowDay = dayOf(r.at);
        if (!rowDay.startsWith(month)) continue;
        const providers = r.provider ? r.provider.split(", ") : [];
        const provider = providers.length === 1 ? (providers[0] as string) : null;
        const cost = this.prices.cost(provider, r.model, r.usage);
        const add = (b: Bucket) =>
          this.addTo(b, orgId, r.spender, provider, r.projectId, r.tokens, cost, r.model);
        add(c.m);
        if (rowDay === day) add(c.d);
      }
      this.counters.set(orgId, c);
      return c;
    }
    if (c.month !== month) {
      c.month = month;
      c.m = emptyBucket();
    }
    if (c.day !== day) {
      c.day = day;
      c.d = emptyBucket();
    }
    return c;
  }

  private readonly prices: PriceTable;

  /** The team a project of this workspace belongs to, or null for a project that is not its own. */
  private teamOf(orgId: string, projectId: string | null | undefined): string | null {
    if (!projectId) return null;
    const ref = this.deps.orgs.project(projectId);
    return ref && ref.orgId === orgId ? ref.teamId : null;
  }

  private addTo(
    b: Bucket,
    orgId: string,
    who: string | null,
    provider: string | null,
    projectId: string | null | undefined,
    tokens: number,
    cost: { usd: number; asOf: string } | null,
    model: string | null = null,
  ): void {
    const teamId = this.teamOf(orgId, projectId);
    b.total += tokens;
    if (!cost) {
      const label = `${provider ?? "unknown"}/${model || "unknown"}`;
      b.unpriced.set(label, (b.unpriced.get(label) ?? 0) + tokens);
    }
    if (who) b.users.set(who, (b.users.get(who) ?? 0) + tokens);
    if (provider) b.providers.set(provider, (b.providers.get(provider) ?? 0) + tokens);
    if (teamId) {
      b.teams.set(teamId, (b.teams.get(teamId) ?? 0) + tokens);
      b.projects.set(projectId as string, (b.projects.get(projectId as string) ?? 0) + tokens);
    }
    if (!cost) return;
    const usd = (key: string) => b.usd.set(key, (b.usd.get(key) ?? 0) + cost.usd);
    usd("*");
    if (who) usd(`person:${who}`);
    if (provider) usd(`provider:${provider}`);
    if (teamId) {
      usd(`team:${teamId}`);
      usd(`project:${projectId}`);
    }
    b.priced.tokens += tokens;
    b.priced.usd += cost.usd;
    if (!b.asOf || cost.asOf < b.asOf) b.asOf = cost.asOf;
  }

  private capFor(policy: SpendPolicy, who: string): Cap {
    const own = policy.people[who];
    return {
      day: own?.day ?? policy.person.day,
      month: own?.month ?? policy.person.month,
    };
  }

  /**
   * Before a model call: refuse it when the person it is attributed to, the workspace or the
   * provider is at a limit. The refusal is a sentence a person can act on; the person and the
   * admins are told once per period.
   */
  admit(orgId: string, a: Attribution, provider: string | null): void {
    const policy = this.spendPolicy(orgId);
    const providerCap = provider ? policy.providers[provider] : undefined;
    const who = a.who;
    const personCap = who ? this.capFor(policy, who) : NO_CAP;
    const teamId = this.teamOf(orgId, a.projectId);
    const teamCap = teamId ? policy.teams[teamId] : undefined;
    const projectCap = teamId && a.projectId ? policy.projects[a.projectId] : undefined;
    if (
      !hasCap(policy.workspace) &&
      !hasCap(personCap) &&
      !providerCap &&
      !teamCap &&
      !projectCap &&
      !policy.money
    )
      return;
    const c = this.countersFor(orgId);
    const name = who ? this.deps.nameOf(who) : "";
    const tail = "An admin can raise it in Settings, Workspace.";
    this.admitMoney(orgId, policy, a, provider, c, name, tail);
    const checks: [number | null, number, string, string][] = [
      [
        personCap.day,
        who ? (c.d.users.get(who) ?? 0) : 0,
        `${c.day}|person:${who}`,
        `${name} has reached today's limit of`,
      ],
      [
        personCap.month,
        who ? (c.m.users.get(who) ?? 0) : 0,
        `${c.month}|person:${who}`,
        `${name} has reached this month's limit of`,
      ],
      [
        policy.workspace.day,
        c.d.total,
        `${c.day}|workspace`,
        "The workspace has reached today's limit of",
      ],
      [
        policy.workspace.month,
        c.m.total,
        `${c.month}|workspace`,
        "The workspace has reached this month's limit of",
      ],
    ];
    if (provider && providerCap) {
      const label = providerLabel(provider);
      checks.push(
        [
          providerCap.day,
          c.d.providers.get(provider) ?? 0,
          `${c.day}|provider:${provider}`,
          `The workspace has reached today's limit on ${label} of`,
        ],
        [
          providerCap.month,
          c.m.providers.get(provider) ?? 0,
          `${c.month}|provider:${provider}`,
          `The workspace has reached this month's limit on ${label} of`,
        ],
      );
    }
    if (teamId && teamCap) {
      const label = `The ${this.deps.orgs.team(teamId)?.team.name ?? teamId} team`;
      checks.push(
        [
          teamCap.day,
          c.d.teams.get(teamId) ?? 0,
          `${c.day}|team:${teamId}`,
          `${label} has reached today's limit of`,
        ],
        [
          teamCap.month,
          c.m.teams.get(teamId) ?? 0,
          `${c.month}|team:${teamId}`,
          `${label} has reached this month's limit of`,
        ],
      );
    }
    if (a.projectId && projectCap) {
      const label = `The project ${this.deps.orgs.project(a.projectId)?.name ?? a.projectId}`;
      checks.push(
        [
          projectCap.day,
          c.d.projects.get(a.projectId) ?? 0,
          `${c.day}|project:${a.projectId}`,
          `${label} has reached today's limit of`,
        ],
        [
          projectCap.month,
          c.m.projects.get(a.projectId) ?? 0,
          `${c.month}|project:${a.projectId}`,
          `${label} has reached this month's limit of`,
        ],
      );
    }
    for (const [limit, used, key, lead] of checks) {
      if (limit === null || used < limit) continue;
      const sentence = `${lead} ${tokensText(limit)} tokens. ${tail}`;
      this.tell(orgId, `${key}|over`, who, {
        verb: "reached",
        what: `a spend limit of ${tokensText(limit)} tokens.`,
        body: sentence,
        whoName: key.includes("|person:") ? name : lead.replace(/ has reached .*$/, ""),
      });
      throw new SpendLimitError(sentence);
    }
  }

  /**
   * The money limits of every scope a call falls in, with what the period has cost so far by
   * estimate: `[limit, spent, mark, who it is about]`, a day's and a month's for each.
   */
  private moneyScopes(
    orgId: string,
    policy: SpendPolicy,
    a: Attribution,
    provider: string | null,
    c: Counters,
    name: string,
  ): [number | null, number, string, string, "today's" | "this month's"][] {
    const m = policy.money;
    if (!m) return [];
    const out: [number | null, number, string, string, "today's" | "this month's"][] = [];
    const push = (cap: Cap | undefined, key: string, scope: string, label: string) => {
      if (!cap) return;
      out.push(
        [cap.day, c.d.usd.get(key) ?? 0, `${c.day}|${scope}|usd`, label, "today's"],
        [cap.month, c.m.usd.get(key) ?? 0, `${c.month}|${scope}|usd`, label, "this month's"],
      );
    };
    const who = a.who;
    if (who) {
      const own = m.people[who];
      push(
        { day: own?.day ?? m.person.day, month: own?.month ?? m.person.month },
        `person:${who}`,
        `person:${who}`,
        name,
      );
    }
    push(m.workspace, "*", "workspace", "The workspace");
    if (provider)
      push(
        m.providers[provider],
        `provider:${provider}`,
        `provider:${provider}`,
        `The workspace's use of ${providerLabel(provider)}`,
      );
    const teamId = this.teamOf(orgId, a.projectId);
    if (teamId) {
      push(
        m.teams[teamId],
        `team:${teamId}`,
        `team:${teamId}`,
        `The ${this.deps.orgs.team(teamId)?.team.name ?? teamId} team`,
      );
      const projectId = a.projectId as string;
      push(
        m.projects[projectId],
        `project:${projectId}`,
        `project:${projectId}`,
        `The project ${this.deps.orgs.project(projectId)?.name ?? projectId}`,
      );
    }
    return out;
  }

  /**
   * Before a model call: refuse it when a money limit of a scope it falls in is reached. The
   * cost is an estimate at list price, and the sentence says so; tokens of a model with no
   * known price cost nothing here, so only a token limit holds those.
   */
  private admitMoney(
    orgId: string,
    policy: SpendPolicy,
    a: Attribution,
    provider: string | null,
    c: Counters,
    name: string,
    tail: string,
  ): void {
    for (const [limit, spent, key, label, period] of this.moneyScopes(
      orgId,
      policy,
      a,
      provider,
      c,
      name,
    )) {
      if (limit === null || spent < limit) continue;
      const sentence = `${label} has reached ${period} limit of ${usdText(limit)}, by estimated cost at list price. ${tail}`;
      this.tell(orgId, `${key}|over`, a.who, {
        verb: "reached",
        what: `a spend limit of ${usdText(limit)} (estimated).`,
        body: sentence,
        whoName: label,
      });
      throw new SpendLimitError(sentence);
    }
  }

  /** After a model call: its tokens count, and the first crossing of 80 % of a limit is told once. */
  spent(
    orgId: string,
    a: Attribution,
    provider: string | null,
    usage: Usage | undefined,
    model: string | null = null,
  ): void {
    const tokens = usageTotal(usage);
    if (tokens <= 0) return;
    const c = this.countersFor(orgId);
    const teamId = this.teamOf(orgId, a.projectId);
    const projectId = teamId ? (a.projectId as string) : null;
    const before = {
      du: a.who ? (c.d.users.get(a.who) ?? 0) : 0,
      mu: a.who ? (c.m.users.get(a.who) ?? 0) : 0,
      dt: c.d.total,
      mt: c.m.total,
      dteam: teamId ? (c.d.teams.get(teamId) ?? 0) : 0,
      mteam: teamId ? (c.m.teams.get(teamId) ?? 0) : 0,
      dproject: projectId ? (c.d.projects.get(projectId) ?? 0) : 0,
      mproject: projectId ? (c.m.projects.get(projectId) ?? 0) : 0,
    };
    const cost = this.prices.cost(provider, model, usage);
    const policy = this.spendPolicy(orgId);
    const who = a.who;
    const name = who ? this.deps.nameOf(who) : "";
    // What each money limit stood at before this call, to tell its first crossing of 80 %.
    const moneyBefore = cost ? this.moneyScopes(orgId, policy, a, provider, c, name) : [];
    this.addTo(c.d, orgId, a.who, provider, a.projectId, tokens, cost, model);
    this.addTo(c.m, orgId, a.who, provider, a.projectId, tokens, cost, model);
    for (const [limit, was, key, label, period] of moneyBefore) {
      if (limit === null || !cost) continue;
      const line = limit * SPEND_WARN;
      const is = was + cost.usd;
      if (was < line && is >= line && is < limit)
        this.tell(orgId, `${key}|warn`, who, {
          verb: "has used",
          what: `80% of ${period} limit of ${usdText(limit)} (estimated).`,
          body: `${label} has used ${usdText(is)} of ${period} limit of ${usdText(limit)}, by estimated cost at list price. At the limit, model calls stop until the period ends or an admin raises it.`,
          whoName: label,
        });
    }
    const personCap = who ? this.capFor(policy, who) : NO_CAP;
    const crossings: [number | null, number, number, string, string, string][] = [
      [personCap.day, before.du, before.du + tokens, `${c.day}|person:${who}`, name, "today's"],
      [
        personCap.month,
        before.mu,
        before.mu + tokens,
        `${c.month}|person:${who}`,
        name,
        "this month's",
      ],
      [
        policy.workspace.day,
        before.dt,
        before.dt + tokens,
        `${c.day}|workspace`,
        "The workspace",
        "today's",
      ],
      [
        policy.workspace.month,
        before.mt,
        before.mt + tokens,
        `${c.month}|workspace`,
        "The workspace",
        "this month's",
      ],
    ];
    const teamCap = teamId ? policy.teams[teamId] : undefined;
    if (teamId && teamCap) {
      const label = `The ${this.deps.orgs.team(teamId)?.team.name ?? teamId} team`;
      crossings.push(
        [
          teamCap.day,
          before.dteam,
          before.dteam + tokens,
          `${c.day}|team:${teamId}`,
          label,
          "today's",
        ],
        [
          teamCap.month,
          before.mteam,
          before.mteam + tokens,
          `${c.month}|team:${teamId}`,
          label,
          "this month's",
        ],
      );
    }
    const projectCap = projectId ? policy.projects[projectId] : undefined;
    if (projectId && projectCap) {
      const label = `The project ${this.deps.orgs.project(projectId)?.name ?? projectId}`;
      crossings.push(
        [
          projectCap.day,
          before.dproject,
          before.dproject + tokens,
          `${c.day}|project:${projectId}`,
          label,
          "today's",
        ],
        [
          projectCap.month,
          before.mproject,
          before.mproject + tokens,
          `${c.month}|project:${projectId}`,
          label,
          "this month's",
        ],
      );
    }
    for (const [limit, was, is, key, whoName, period] of crossings) {
      if (limit === null) continue;
      const line = limit * SPEND_WARN;
      if (was < line && is >= line && is < limit)
        this.tell(orgId, `${key}|warn`, who, {
          verb: "has used",
          what: `80% of ${period} limit of ${tokensText(limit)} tokens.`,
          body: `${whoName} has used ${tokensText(is)} of ${period} limit of ${tokensText(limit)} tokens. At the limit, model calls stop until the period ends or an admin raises it.`,
          whoName,
        });
    }
  }

  /** File one notice per period and scope: to the person it concerns and to the workspace's admins. */
  private tell(
    orgId: string,
    mark: string,
    who: string | null,
    n: { verb: string; what: string; body: string; whoName: string },
  ): void {
    const o = this.org(orgId);
    if (o.marks[mark]) {
      // The limit was told when it was first reached. A person whose session it stops later
      // in the same period is told once too, alone: it waits on them to ask for more.
      const own = `${mark}|to:${who}`;
      if (!who || !mark.endsWith("|over") || mark.includes(`|person:${who}|`) || o.marks[own])
        return;
      o.marks[own] = this.now();
      this.persistClock();
      this.deps.notify(who, {
        kind: "blocked",
        who: n.whoName,
        verb: n.verb,
        what: n.what,
        body: n.body,
        link: "henosis://inbox",
        route: `#/settings?workspace=${encodeURIComponent(orgId)}`,
        tag: `spend:${orgId}:${mark}`,
        waits: true,
      });
      return;
    }
    // Marks of earlier periods are of no use any more.
    const day = dayOf(this.now());
    for (const k of Object.keys(o.marks))
      if (!k.startsWith(day) && !k.startsWith(`${day.slice(0, 7)}|`)) delete o.marks[k];
    o.marks[mark] = this.now();
    // A limit that was reached stopped this person's session, whoever's limit it is.
    const stopped = mark.endsWith("|over") ? who : null;
    if (stopped) o.marks[`${mark}|to:${stopped}`] = this.now();
    this.persistClock();
    const to = new Set<string>();
    if (who && (mark.includes("|person:") || stopped)) to.add(who);
    // A team's limit, or a project's, is also its leads' to know.
    const scoped = mark.match(/\|(team|project):([^|]+)/);
    const teamId = scoped
      ? scoped[1] === "team"
        ? (scoped[2] as string)
        : this.teamOf(orgId, scoped[2] as string)
      : null;
    for (const p of this.deps.orgs.people(orgId)) {
      if (p.role === "admin") to.add(p.id);
      else if (teamId && p.teams.some((t) => t.teamId === teamId && t.role !== "member"))
        to.add(p.id);
    }
    for (const userId of to)
      this.deps.notify(userId, {
        kind: "blocked",
        who: n.whoName,
        verb: n.verb,
        what: n.what,
        body: n.body,
        link: "henosis://inbox",
        route: `#/settings?workspace=${encodeURIComponent(orgId)}`,
        tag: `spend:${orgId}:${mark}`,
        // The person whose session it stopped is reached when the app is closed (reachRules.ts).
        ...(userId === stopped ? { waits: true } : {}),
      });
  }

  /** What models.ts asks before and tells after every model call of a workspace. */
  readonly meter: ModelMeter = {
    before: (orgId, use, provider) => this.admit(orgId, use, provider),
    after: (orgId, use, provider, model, usage) => {
      this.spent(orgId, use, provider, usage, model);
      // A session's turn and a council's answer are in their logs; these have no log of their own.
      if (use.purpose === "session" || use.purpose === "council") return;
      const names = { desk: "Desk", "skill-draft": "Skill writer", guard: "Guard screen" } as const;
      this.record(orgId, {
        kind: use.purpose,
        agent: names[use.purpose],
        provider,
        model,
        spender: use.who,
        askedBy: use.who ? [{ id: use.who, name: this.deps.nameOf(use.who) }] : [],
        projectId: use.projectId ?? null,
        sessionId: use.sessionId ?? null,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...usage },
        tokens: usageTotal(usage),
        outcome: use.purpose === "guard" ? "screened" : "",
      });
    },
  };

  /** The caps and this period's use against each, as one person may read them. */
  spendView(orgId: string, userId: string, admin: boolean, page: SpendPeoplePage = {}): SpendView {
    const policy = this.spendPolicy(orgId);
    const c = this.countersFor(orgId);
    const money = policy.money;
    const use = (cap: Cap, d: number, m: number, key: string, usd: Cap = NO_CAP) => ({
      day: {
        limit: cap.day,
        used: d,
        cost: c.d.usd.get(key) ?? null,
        ...(usd.day !== null ? { limitUsd: usd.day } : {}),
      },
      month: {
        limit: cap.month,
        used: m,
        cost: c.m.usd.get(key) ?? null,
        ...(usd.month !== null ? { limitUsd: usd.month } : {}),
      },
    });
    /** A person's money limit: their own, else what every person has. */
    const moneyFor = (id: string): Cap => ({
      day: money?.people[id]?.day ?? money?.person.day ?? null,
      month: money?.people[id]?.month ?? money?.person.month ?? null,
    });
    const of = (id: string) => ({
      id,
      name: this.deps.nameOf(id),
      ...use(
        this.capFor(policy, id),
        c.d.users.get(id) ?? 0,
        c.m.users.get(id) ?? 0,
        `person:${id}`,
        moneyFor(id),
      ),
      own: policy.people[id] !== undefined || money?.people[id] !== undefined,
    });
    const org = this.deps.orgs.orgs.orgs.find((o) => o.id === orgId);
    const rate = c.m.priced.tokens > 0 ? (c.m.priced.usd / c.m.priced.tokens) * 1_000_000 : null;
    const unset = spendUnset(policy);
    const members = this.deps.orgs.members(orgId).length;
    const suggestedMonth = Math.max(
      SUGGESTED_MIN_WORKSPACE_MONTH,
      members * SUGGESTED_TOKENS_PER_PERSON_MONTH,
    );
    const ids = new Set<string>([
      ...c.m.users.keys(),
      ...Object.keys(policy.people),
      ...Object.keys(money?.people ?? {}),
    ]);
    for (const p of this.deps.orgs.members(orgId)) ids.add(p.id);
    const providers = new Set<string>([
      ...c.m.providers.keys(),
      ...Object.keys(policy.providers),
      ...Object.keys(money?.providers ?? {}),
    ]);
    const mine = of(userId);
    const ownMoney = moneyFor(userId);
    const unpricedModels = [...c.m.unpriced]
      .map(([label, tokens]) => {
        const at = label.indexOf("/");
        return { provider: label.slice(0, at), model: label.slice(at + 1), tokens };
      })
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 50);
    return {
      // What other people's limits are is the admins' to read; one's own limit is one's own.
      policy: admin
        ? policy
        : {
            ...NO_SPEND_POLICY,
            person: this.capFor(policy, userId),
            ...(hasCap(ownMoney) ? { money: { ...NO_SPEND_POLICY, person: ownMoney } } : {}),
          },
      canManage: admin,
      day: c.day,
      month: c.month,
      workspace: use(policy.workspace, c.d.total, c.m.total, "*", money?.workspace),
      mine: { day: mine.day, month: mine.month },
      ...(admin
        ? this.spendPeople([...ids].map(of), page, Object.keys(money?.people ?? {}))
        : {
            people: [],
            peopleTotal: 0,
            peopleMatched: 0,
            peopleOffset: 0,
            peopleNext: null,
            watch: [],
            watchTotal: 0,
            moneyPeople: [],
          }),
      providers: admin
        ? [...providers].sort().map((provider) => ({
            provider,
            ...use(
              policy.providers[provider] ?? NO_CAP,
              c.d.providers.get(provider) ?? 0,
              c.m.providers.get(provider) ?? 0,
              `provider:${provider}`,
              money?.providers[provider],
            ),
          }))
        : [],
      teams: admin
        ? (org?.teams ?? []).map((t) => ({
            id: t.id,
            name: t.name,
            ...use(
              policy.teams[t.id] ?? NO_CAP,
              c.d.teams.get(t.id) ?? 0,
              c.m.teams.get(t.id) ?? 0,
              `team:${t.id}`,
              money?.teams[t.id],
            ),
          }))
        : [],
      projects: admin
        ? (org?.teams ?? []).flatMap((t) =>
            t.projects
              .filter(
                (p) =>
                  policy.projects[p.id] !== undefined ||
                  money?.projects[p.id] !== undefined ||
                  (c.m.projects.get(p.id) ?? 0) > 0,
              )
              .map((p) => ({
                id: p.id,
                name: p.name,
                teamId: t.id,
                ...use(
                  policy.projects[p.id] ?? NO_CAP,
                  c.d.projects.get(p.id) ?? 0,
                  c.m.projects.get(p.id) ?? 0,
                  `project:${p.id}`,
                  money?.projects[p.id],
                ),
              })),
          )
        : [],
      estimate: {
        rate,
        asOf: c.m.asOf,
        priced: c.m.priced.tokens,
        unpriced: c.m.total - c.m.priced.tokens,
        ...(admin && unpricedModels.length > 0 ? { unpricedModels } : {}),
      },
      unset,
      suggested:
        admin && unset
          ? {
              workspaceMonth: suggestedMonth,
              cost: rate === null ? null : (suggestedMonth * rate) / 1_000_000,
            }
          : null,
    };
  }

  /** The people of a spend view: one page of them, those at or near a limit, and those with a money limit. */
  private spendPeople(
    all: SpendPerson[],
    page: SpendPeoplePage,
    withMoney: string[],
  ): Pick<
    SpendView,
    | "people"
    | "peopleTotal"
    | "peopleMatched"
    | "peopleOffset"
    | "peopleNext"
    | "watch"
    | "watchTotal"
    | "moneyPeople"
  > {
    all.sort((a, b) => b.month.used - a.month.used || a.name.localeCompare(b.name));
    const q = (page.q ?? "").trim().toLowerCase();
    const matched = q
      ? all.filter((p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
      : all;
    const limit = Math.max(1, Math.min(page.limit ?? SPEND_PEOPLE_PAGE, SPEND_PEOPLE_PAGE_MAX));
    let offset = page.offset ?? 0;
    if (offset > 0 && offset >= matched.length)
      offset = Math.max(0, Math.floor((matched.length - 1) / limit) * limit);
    const tone = (use: CapUse): 0 | 1 | 2 =>
      use.limit === null || use.limit <= 0
        ? 0
        : use.used >= use.limit
          ? 2
          : use.used / use.limit >= 0.8
            ? 1
            : 0;
    const toneOf = (p: SpendPerson) => tone(p.day) || tone(p.month);
    const watched = all
      .filter((p) => toneOf(p) > 0)
      .sort((a, b) => toneOf(b) - toneOf(a) || a.name.localeCompare(b.name));
    const money = new Set(withMoney);
    return {
      people: matched.slice(offset, offset + limit),
      peopleTotal: all.length,
      peopleMatched: matched.length,
      peopleOffset: offset,
      peopleNext: offset + limit < matched.length ? offset + limit : null,
      watch: watched.slice(0, SPEND_WATCH_MAX),
      watchTotal: watched.length,
      moneyPeople: all.filter((p) => money.has(p.id)),
    };
  }

  /**
   * A workspace connected a model key: from here its agents spend its own money. While no
   * limit is set, its admins are told so once, plainly, with a limit to start from.
   */
  keyConnected(orgId: string): void {
    if (!spendUnset(this.spendPolicy(orgId))) return;
    const members = this.deps.orgs.members(orgId).length;
    const suggested = Math.max(
      SUGGESTED_MIN_WORKSPACE_MONTH,
      members * SUGGESTED_TOKENS_PER_PERSON_MONTH,
    );
    const o = this.org(orgId);
    if (o.marks.nolimit) return;
    o.marks.nolimit = this.now();
    this.persistClock();
    for (const p of this.deps.orgs.members(orgId)) {
      if (p.role !== "admin") continue;
      this.deps.notify(p.id, {
        kind: "blocked",
        who: "The workspace",
        verb: "has",
        what: "no spend limit set.",
        body: `No spend limit is set, so no model call is refused for spend. A limit of ${tokensText(suggested)} tokens a month for the workspace is a place to start; set it in Settings, Workspace.`,
        link: "henosis://inbox",
        route: `#/settings?workspace=${encodeURIComponent(orgId)}`,
        tag: `spend:${orgId}:nolimit`,
      });
    }
  }

  // ---- legal hold ----------------------------------------------------------------------------

  private holdsOf(orgId: string): {
    workspace: HoldMark | null;
    projects: Record<string, HoldMark>;
  } {
    const raw = this.policyField("hold", orgId);
    const mark = (v: unknown): HoldMark | null =>
      isRecord(v) && typeof v.by === "string" && typeof v.at === "number"
        ? {
            by: v.by,
            byName: typeof v.byName === "string" ? v.byName : v.by,
            at: v.at,
            reason: typeof v.reason === "string" ? v.reason : "",
          }
        : null;
    const projects: Record<string, HoldMark> = {};
    if (isRecord(raw) && isRecord(raw.projects))
      for (const [id, v] of Object.entries(raw.projects)) {
        const m = mark(v);
        if (m) projects[id] = m;
      }
    return { workspace: isRecord(raw) ? mark(raw.workspace) : null, projects };
  }

  /** What holds a project's sessions: the workspace's hold, the project's own, or nothing. */
  heldBy(orgId: string, projectId: string): "workspace" | "project" | null {
    const h = this.holdsOf(orgId);
    return h.workspace ? "workspace" : h.projects[projectId] ? "project" : null;
  }

  holdView(orgId: string, admin: boolean): HoldView {
    const h = this.holdsOf(orgId);
    const any = h.workspace !== null || Object.keys(h.projects).length > 0;
    return {
      workspace: h.workspace,
      projects: Object.entries(h.projects)
        .map(([id, hold]) => ({ id, name: this.deps.orgs.project(id)?.name ?? id, hold }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      canManage: admin,
      sessions: any
        ? this.sessions(orgId).filter((r) => this.heldBy(orgId, r.projectId) !== null).length
        : 0,
    };
  }

  /**
   * Place a legal hold on the workspace (`scope` null) or one of its projects, or lift it.
   * Placing and lifting are both rows of the trail, with who and why.
   */
  setHold(
    orgId: string,
    scope: string | null,
    on: boolean,
    by: string,
    rawReason: unknown,
  ): HoldView {
    const h = this.holdsOf(orgId);
    const reason =
      typeof rawReason === "string" ? rawReason.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    const ref = scope ? this.deps.orgs.project(scope) : null;
    if (scope && (!ref || ref.orgId !== orgId))
      throw new GovernanceError("not_found", `There is no project ${scope} in this workspace.`);
    const where = ref ? `the project ${ref.name}` : "the workspace";
    const held = scope ? h.projects[scope] : h.workspace;
    if (on) {
      if (held)
        throw new GovernanceError(
          "conflict",
          `A hold is already on ${where}, placed by ${held.byName} on ${dayOf(held.at)}.`,
        );
      if (reason.length < 3)
        throw new GovernanceError(
          "invalid",
          "Say why the hold is placed, in a few words: the matter or the request it answers.",
        );
      const mark: HoldMark = { by, byName: this.deps.nameOf(by), at: this.now(), reason };
      if (scope) h.projects[scope] = mark;
      else h.workspace = mark;
    } else {
      if (!held) throw new GovernanceError("not_found", `There is no hold on ${where}.`);
      if (scope) delete h.projects[scope];
      else h.workspace = null;
    }
    this.writeField("hold", orgId, h);
    this.recordAdmin(
      orgId,
      by,
      on ? "hold placed" : "hold lifted",
      on
        ? `Legal hold placed on ${where}: ${reason}`
        : `Legal hold lifted from ${where}${reason ? `: ${reason}` : ""}`,
      { projectId: scope },
    );
    this.deps.log?.(
      `hold: ${by} ${on ? "placed a hold on" : "lifted the hold from"} ${scope ?? orgId}`,
    );
    return this.holdView(orgId, true);
  }

  // ---- retention ---------------------------------------------------------------------------

  retention(orgId: string): RetentionPolicy {
    const raw = this.policyField("retention", orgId);
    const days = isRecord(raw) && typeof raw.days === "number" ? Math.floor(raw.days) : null;
    return { days: days !== null && days >= 1 ? Math.min(days, MAX_RETENTION_DAYS) : null };
  }

  setRetention(orgId: string, raw: unknown): RetentionPolicy {
    const days = isRecord(raw) ? raw.days : undefined;
    if (days !== null && !(typeof days === "number" && Number.isInteger(days) && days >= 1))
      throw new GovernanceError(
        "invalid",
        "Retention is a whole number of days, or empty to keep everything.",
      );
    if (typeof days === "number" && days > MAX_RETENTION_DAYS)
      throw new GovernanceError("invalid", `Retention is ${MAX_RETENTION_DAYS} days at most.`);
    this.writeField("retention", orgId, { days });
    // Sessions the server has not clocked yet are clocked from now, never from a guess.
    const o = this.org(orgId);
    const now = this.now();
    for (const ref of this.sessions(orgId)) o.seen[ref.sessionId] ??= now;
    this.persistClock();
    return { days };
  }

  /** Why a session past its time is kept, or null when nothing in it waits. */
  private waiting(ref: SessionRef): string | null {
    const session = this.load(ref);
    if (!session) return null;
    for (const branch of session.branches()) {
      const st = session.state(branch);
      if (st.currentTurn) return "a turn is running";
      if (Object.values(st.approvals).some((a) => a.status === "pending"))
        return "an approval is open";
      if (Object.values(st.plans).some((p) => p.status === "proposed")) return "a plan is open";
    }
    return null;
  }

  private overdue(
    orgId: string,
    now: number,
  ): { due: SessionRef[]; exempt: SessionRef[]; held: SessionRef[]; all: number } {
    const { days } = this.retention(orgId);
    const refs = this.sessions(orgId);
    const due: SessionRef[] = [];
    const exempt: SessionRef[] = [];
    const held: SessionRef[] = [];
    if (days === null) return { due, exempt, held, all: refs.length };
    const o = this.org(orgId);
    for (const ref of refs) {
      const last = o.seen[ref.sessionId];
      if (last === undefined || now - last < days * DAY_MS) continue;
      // A legal hold comes first: nothing under it is deleted, whatever else is true of it.
      if (this.heldBy(orgId, ref.projectId)) held.push(ref);
      else (this.waiting(ref) ? exempt : due).push(ref);
    }
    return { due, exempt, held, all: refs.length };
  }

  retentionView(orgId: string, admin: boolean): RetentionView {
    const { days } = this.retention(orgId);
    const now = this.now();
    const { due, exempt, held, all } = this.overdue(orgId, now);
    const swept = this.org(orgId).sweptAt;
    return {
      days,
      canManage: admin,
      nextSweepAt: days === null ? null : Math.max(now, (swept || now) + RETENTION_SWEEP_MS),
      sessions: all,
      due: due.length,
      exempt: exempt.length,
      held: held.length,
    };
  }

  /**
   * One look at every workspace that set a retention: at most once per interval each. Sessions
   * past their time are deleted; one the server has never clocked is clocked from now.
   */
  sweep(now = this.now()): number {
    // Every request asks; the settings are read once a minute at most.
    if (now >= this.lookedAt && now - this.lookedAt < SWEEP_LOOK_MS) return 0;
    this.lookedAt = now;
    const doc = this.deps.store.readDoc(POLICY_DOC);
    const set = isRecord(doc) && isRecord(doc.retention) ? doc.retention : {};
    let deleted = 0;
    for (const org of this.deps.orgs.orgs.orgs) {
      if (set[org.id] === undefined) continue;
      const { days } = this.retention(org.id);
      if (days === null) continue;
      const o = this.org(org.id);
      if (o.sweptAt && now - o.sweptAt < RETENTION_SWEEP_MS) continue;
      o.sweptAt = now;
      for (const ref of this.sessions(org.id)) o.seen[ref.sessionId] ??= now;
      for (const ref of this.overdue(org.id, now).due) {
        try {
          this.deleteSession(org.id, ref.sessionId, { by: null, reason: "retention" });
          deleted++;
        } catch (err) {
          this.deps.log?.(
            `retention: ${ref.sessionId} not deleted: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      this.persistClock();
    }
    return deleted;
  }

  /**
   * Delete one session: its log, its files, and what it was open in. Its audit rows stay,
   * with every field that named something emptied, and the delete is a row of its own.
   */
  deleteSession(
    orgId: string,
    sessionId: string,
    how: { by: string | null; reason: "retention" | "admin" },
  ): void {
    const ref = this.sessions(orgId).find((r) => r.sessionId === sessionId);
    if (!ref) throw new GovernanceError("not_found", "That session does not exist.");
    const hold = this.heldBy(orgId, ref.projectId);
    if (hold)
      throw new GovernanceError(
        "conflict",
        `This session is under a legal hold on ${hold === "workspace" ? "the workspace" : "its project"}. Nothing under a hold is deleted; an admin lifts the hold first, in Settings, Workspace.`,
      );
    const session = this.load(ref);
    if (how.reason === "admin" && session?.branches().some((b) => session.state(b).currentTurn))
      throw new GovernanceError(
        "conflict",
        "The agent is working in this session. Stop it, then delete the session.",
      );
    const o = this.org(orgId);
    const now = this.now();
    const mark = {
      at: now,
      by: how.by,
      byName: how.by ? this.deps.nameOf(how.by) : null,
      reason: how.reason,
    };
    this.append(
      orgId,
      this.rowsOfSession(orgId, ref).map((row) => ({
        ...emptiedRow(row, mark),
        id: `gone:${now.toString(36)}:${row.id}`,
      })),
    );
    this.deps.removeSession(ref.projectId, sessionId);
    this.deps.store.deleteLog("session", sessionId);
    rmSync(sessionDir(this.deps.root, sessionId), { recursive: true, force: true });
    delete o.stamps[sessionId];
    delete o.seen[sessionId];
    this.cache.delete(sessionId);
    this.index.delete(sessionId);
    this.homes.delete(sessionId);
    this.record(orgId, {
      kind: "delete",
      at: now,
      projectId: ref.projectId,
      sessionId,
      agent: how.reason === "retention" ? "Retention" : "",
      askedBy: how.by ? [{ id: how.by, name: this.deps.nameOf(how.by) }] : [],
      outcome: "deleted",
      note:
        how.reason === "retention"
          ? `Deleted under retention on ${dayOf(now)}`
          : `Deleted by an admin on ${dayOf(now)}`,
    });
    this.persistClock();
    this.deps.log?.(
      `retention: session ${sessionId} of ${orgId} deleted (${how.reason}${how.by ? ` by ${how.by}` : ""})`,
    );
  }
}

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google Gemini",
  custom: "the custom endpoint",
  demo: "the demo model",
};

export function providerLabel(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider;
}
