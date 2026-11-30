/**
 * Governance (docs/26_governance.md): what a workspace can show an auditor, kept in one place.
 *
 * - The audit trail: rows derived from the session logs and the chat log (audit.ts), with the
 *   few things a log does not hold kept in the store document `audit`: the wall-clock time of
 *   every agent turn and council answer (a log's own clock is logical), the runs that have no
 *   log of their own (a desk answer, a skill draft, a guard screen, an export, a delete), and
 *   the rows of sessions that were deleted, with their content fields emptied.
 * - Spend caps: `policy.spend[orgId]`, enforced before every model call (models.ts calls
 *   `admit` and `record`). The totals of the day and the month are running counters per
 *   workspace, person and provider, rebuilt from the audit rows the first time they are needed.
 * - Retention: `policy.retention[orgId]`, a sweep that deletes session logs past their time,
 *   and an admin's delete of one session. Either leaves the audit row, emptied.
 *
 * Days and months are UTC, as the glance's "tokens today" is.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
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
import type { ChatHost } from "./chatHost.js";
import { dayOf } from "./glance.js";
import type { ModelMeter, ModelUse } from "./models.js";
import { POLICY_DOC } from "./network.js";
import type { NotificationInput } from "./notify.js";
import type { OrgRegistry } from "./orgs.js";
import type { SessionPrivacy } from "./privacy.js";
import type { ProjectHost } from "./projectHost.js";
import { sessionDir } from "./storage.js";
import type { LiveStore } from "./store/index.js";

/** The clock: when each turn started, when each session last moved, which notices were sent. */
export const AUDIT_DOC = "audit";
/** The rows that have no log of their own, and the rows kept of deleted sessions. */
export const AUDIT_ROWS_DOC = "audit-rows";
/** The clock is written at most this often while events arrive; the rows, as they are recorded. */
const CLOCK_WRITE_MS = 1000;
/** The retention sweep looks at the settings at most this often, however many requests ask. */
const SWEEP_LOOK_MS = 60_000;
/** How many recorded rows (runs without a log of their own) a workspace keeps; the oldest go first. */
export const MAX_RECORDED_ROWS = 20_000;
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
}

export const NO_CAP: Cap = { day: null, month: null };
export const NO_SPEND_POLICY: SpendPolicy = {
  workspace: NO_CAP,
  person: NO_CAP,
  people: {},
  providers: {},
};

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
  rows: AuditRow[];
  kept: AuditRow[];
  /** Notices already sent, by `<period>|<scope>|<level>`. */
  marks: Record<string, number>;
  sweptAt: number;
}

interface Bucket {
  total: number;
  users: Map<string, number>;
  providers: Map<string, number>;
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
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
}

/** What Settings shows of one cap: the limit and what the period has used against it. */
export interface CapUse {
  limit: number | null;
  used: number;
}

export interface SpendView {
  policy: SpendPolicy;
  canManage: boolean;
  day: string;
  month: string;
  workspace: { day: CapUse; month: CapUse };
  /** The asker's own use against their own limit. */
  mine: { day: CapUse; month: CapUse };
  /** For an admin: every person who used tokens this month or has a limit of their own. */
  people: { id: string; name: string; day: CapUse; month: CapUse; own: boolean }[];
  providers: { provider: string; day: CapUse; month: CapUse }[];
}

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
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const emptyBucket = (): Bucket => ({ total: 0, users: new Map(), providers: new Map() });

function capOf(v: unknown): Cap {
  const n = (x: unknown) =>
    typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.floor(x) : null;
  return isRecord(v) ? { day: n(v.day), month: n(v.month) } : { ...NO_CAP };
}

const hasCap = (c: Cap) => c.day !== null || c.month !== null;

export function normalizeSpend(raw: unknown): SpendPolicy {
  if (!isRecord(raw))
    return { workspace: { ...NO_CAP }, person: { ...NO_CAP }, people: {}, providers: {} };
  const map = (v: unknown): Record<string, Cap> => {
    const out: Record<string, Cap> = {};
    if (!isRecord(v)) return out;
    for (const [k, c] of Object.entries(v).slice(0, 500)) {
      const cap = capOf(c);
      if (k && k.length <= 128 && hasCap(cap)) out[k] = cap;
    }
    return out;
  };
  return {
    workspace: capOf(raw.workspace),
    person: capOf(raw.person),
    people: map(raw.people),
    providers: map(raw.providers),
  };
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
  private readonly cache = new Map<string, { key: string; rows: AuditRow[] }>();
  private counter = 0;

  constructor(private readonly deps: GovernanceDeps) {
    this.reload();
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
    const rowsDoc = this.deps.store.readDoc(AUDIT_ROWS_DOC);
    const rowsOf = isRecord(rowsDoc) && isRecord(rowsDoc.orgs) ? rowsDoc.orgs : {};
    const file: Record<string, OrgAudit> = {};
    const nums = (v: unknown): Record<string, number> => {
      const out: Record<string, number> = {};
      if (isRecord(v))
        for (const [k, n] of Object.entries(v)) if (typeof n === "number") out[k] = n;
      return out;
    };
    for (const orgId of new Set([...Object.keys(orgs), ...Object.keys(rowsOf)])) {
      const raw = isRecord(orgs[orgId]) ? (orgs[orgId] as Record<string, unknown>) : {};
      const kept = isRecord(rowsOf[orgId]) ? (rowsOf[orgId] as Record<string, unknown>) : {};
      const stamps: Record<string, Record<string, number>> = {};
      if (isRecord(raw.stamps))
        for (const [id, v] of Object.entries(raw.stamps)) stamps[id] = nums(v);
      file[orgId] = {
        stamps,
        seen: nums(raw.seen),
        council: nums(raw.council),
        rows: Array.isArray(kept.rows) ? (kept.rows as AuditRow[]) : [],
        kept: Array.isArray(kept.kept) ? (kept.kept as AuditRow[]) : [],
        marks: nums(raw.marks),
        sweptAt: typeof raw.sweptAt === "number" ? raw.sweptAt : 0,
      };
    }
    this.file = file;
    this.counters.clear();
  }

  private org(orgId: string): OrgAudit {
    let o = this.file[orgId];
    if (!o) {
      o = { stamps: {}, seen: {}, council: {}, rows: [], kept: [], marks: {}, sweptAt: 0 };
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

  /** The recorded rows and the rows kept of deleted sessions, now. */
  private persistRows(): void {
    this.write(AUDIT_ROWS_DOC, ({ rows, kept }) => ({ rows, kept }));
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

  /** Every session event passes here: a turn's start is clocked, and the session's last event. */
  onSessionEvent(orgId: string, sessionId: string, e: SessionEvent): void {
    const o = this.org(orgId);
    const now = this.now();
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
    const dir = join(sessionDir(this.deps.root, ref.sessionId), "blobs");
    return (hash) => {
      const held = ref.live?.store.get(hash);
      if (held !== undefined) return held;
      if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
      const path = join(dir, hash);
      try {
        if (!existsSync(path) || statSync(path).size > 400_000) return undefined;
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    };
  }

  private rowsOfSession(orgId: string, ref: SessionRef): AuditRow[] {
    const o = this.org(orgId);
    const stamps = o.stamps[ref.sessionId] ?? {};
    const held = this.cache.get(ref.sessionId);
    // A session open here is keyed by where its branches stand. One only in the store cannot
    // change while it is not open, so it is keyed by its clock and not read again.
    const live = ref.live;
    const key = live
      ? `${live
          .branches()
          .map((b) => live.log.head(b)?.id ?? "")
          .join(",")}|${Object.keys(stamps).length}`
      : `stored|${Object.keys(stamps).length}|${o.seen[ref.sessionId] ?? 0}`;
    if (held?.key === key) return held.rows;
    const session = this.load(ref);
    if (!session) return [];
    const rows = sessionRows(session, {
      orgId,
      projectId: ref.projectId,
      sessionId: ref.sessionId,
      stamps,
      nameOf: this.deps.nameOf,
      blob: this.blobOf(ref),
    });
    this.cache.set(ref.sessionId, { key, rows });
    return rows;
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

  /** Every row of a workspace, as the logs hold them: nothing withheld, nothing filtered. */
  allRows(orgId: string): AuditRow[] {
    const o = this.org(orgId);
    const out: AuditRow[] = [];
    for (const ref of this.sessions(orgId)) out.push(...this.rowsOfSession(orgId, ref));
    out.push(...this.councilRowsOf(orgId), ...o.rows, ...o.kept);
    return out;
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
    const out: AuditRow[] = [];
    for (const row of this.allRows(orgId)) {
      if (!reader.admin && !(row.projectId && reader.leads(row.projectId))) continue;
      const shown =
        row.sessionId &&
        !row.deleted &&
        this.deps.privacy.isPrivate(row.sessionId) &&
        !this.deps.privacy.reads(reader.userId, row.sessionId)
          ? withholdRow(row)
          : row;
      if (matches(shown, q)) out.push(shown);
    }
    return sortRows(out);
  }

  /** Record a run or an act that has no log of its own. */
  record(
    orgId: string,
    seed: { kind: AuditKind } & Partial<Omit<AuditRow, "id" | "kind" | "orgId">>,
  ): AuditRow {
    const o = this.org(orgId);
    const at = seed.at ?? this.now();
    this.counter += 1;
    const row = blankRow({
      ...seed,
      id: `${seed.kind}:${orgId}:${at.toString(36)}${this.counter.toString(36)}`,
      orgId,
      at,
    });
    o.rows.push(row);
    if (o.rows.length > MAX_RECORDED_ROWS) o.rows.splice(0, o.rows.length - MAX_RECORDED_ROWS);
    this.persistRows();
    return row;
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
    const o = this.org(orgId);
    const now = this.now();
    for (let i = o.rows.length - 1; i >= 0 && i >= o.rows.length - 20; i--) {
      const r = o.rows[i] as AuditRow;
      if (r.kind !== kind || r.spender !== who || r.outcome !== "" || now - (r.at ?? 0) > 120_000)
        continue;
      o.rows[i] = { ...r, ...more, outcome: more.outcome || "answered" };
      this.persistRows();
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

  private policyField(field: "spend" | "retention", orgId: string): unknown {
    const doc = this.deps.store.readDoc(POLICY_DOC);
    const all = isRecord(doc) ? doc[field] : undefined;
    return isRecord(all) ? all[orgId] : undefined;
  }

  /** Write one of this module's fields for one workspace; every other part of the document stays. */
  private writeField(field: "spend" | "retention", orgId: string, value: unknown): void {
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
    const bad = (v: unknown): boolean =>
      v !== undefined &&
      v !== null &&
      !(typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e15);
    const check = (c: unknown) => {
      if (c === undefined || c === null) return;
      if (!isRecord(c) || bad(c.day) || bad(c.month))
        throw new GovernanceError(
          "invalid",
          "A limit is a number of tokens, or empty for no limit.",
        );
    };
    check(raw.workspace);
    check(raw.person);
    for (const group of [raw.people, raw.providers]) {
      if (group === undefined || group === null) continue;
      if (!isRecord(group))
        throw new GovernanceError("invalid", "Limits per person and per provider are objects.");
      for (const c of Object.values(group)) check(c);
    }
    const next = normalizeSpend({ ...this.spendPolicy(orgId), ...raw });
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
      for (const r of this.allRows(orgId)) {
        if (r.at === null || r.tokens <= 0) continue;
        const rowDay = dayOf(r.at);
        if (!rowDay.startsWith(month)) continue;
        const providers = r.provider ? r.provider.split(", ") : [];
        this.addTo(
          c.m,
          r.spender,
          providers.length === 1 ? (providers[0] as string) : null,
          r.tokens,
        );
        if (rowDay === day)
          this.addTo(
            c.d,
            r.spender,
            providers.length === 1 ? (providers[0] as string) : null,
            r.tokens,
          );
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

  private addTo(b: Bucket, who: string | null, provider: string | null, tokens: number): void {
    b.total += tokens;
    if (who) b.users.set(who, (b.users.get(who) ?? 0) + tokens);
    if (provider) b.providers.set(provider, (b.providers.get(provider) ?? 0) + tokens);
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
    if (!hasCap(policy.workspace) && !hasCap(personCap) && !providerCap) return;
    const c = this.countersFor(orgId);
    const name = who ? this.deps.nameOf(who) : "";
    const tail = "An admin can raise it in Settings, Workspace.";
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
    for (const [limit, used, key, lead] of checks) {
      if (limit === null || used < limit) continue;
      const sentence = `${lead} ${tokensText(limit)} tokens. ${tail}`;
      this.tell(orgId, `${key}|over`, who, {
        verb: "reached",
        what: `a spend limit of ${tokensText(limit)} tokens.`,
        body: sentence,
        whoName: key.includes("|person:") ? name : "The workspace",
      });
      throw new SpendLimitError(sentence);
    }
  }

  /** After a model call: its tokens count, and the first crossing of 80 % of a limit is told once. */
  spent(orgId: string, a: Attribution, provider: string | null, usage: Usage | undefined): void {
    const tokens = usageTotal(usage);
    if (tokens <= 0) return;
    const c = this.countersFor(orgId);
    const before = {
      du: a.who ? (c.d.users.get(a.who) ?? 0) : 0,
      mu: a.who ? (c.m.users.get(a.who) ?? 0) : 0,
      dt: c.d.total,
      mt: c.m.total,
    };
    this.addTo(c.d, a.who, provider, tokens);
    this.addTo(c.m, a.who, provider, tokens);
    const policy = this.spendPolicy(orgId);
    const who = a.who;
    const personCap = who ? this.capFor(policy, who) : NO_CAP;
    const name = who ? this.deps.nameOf(who) : "";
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
    if (o.marks[mark]) return;
    // Marks of earlier periods are of no use any more.
    const day = dayOf(this.now());
    for (const k of Object.keys(o.marks))
      if (!k.startsWith(day) && !k.startsWith(`${day.slice(0, 7)}|`)) delete o.marks[k];
    o.marks[mark] = this.now();
    this.persistClock();
    const to = new Set<string>();
    if (who && mark.includes("|person:")) to.add(who);
    for (const p of this.deps.orgs.members(orgId)) if (p.role === "admin") to.add(p.id);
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
      });
  }

  /** What models.ts asks before and tells after every model call of a workspace. */
  readonly meter: ModelMeter = {
    before: (orgId, use, provider) => this.admit(orgId, use, provider),
    after: (orgId, use, provider, model, usage) => {
      this.spent(orgId, use, provider, usage);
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
  spendView(orgId: string, userId: string, admin: boolean): SpendView {
    const policy = this.spendPolicy(orgId);
    const c = this.countersFor(orgId);
    const use = (cap: Cap, d: number, m: number) => ({
      day: { limit: cap.day, used: d },
      month: { limit: cap.month, used: m },
    });
    const of = (id: string) => ({
      id,
      name: this.deps.nameOf(id),
      ...use(this.capFor(policy, id), c.d.users.get(id) ?? 0, c.m.users.get(id) ?? 0),
      own: policy.people[id] !== undefined,
    });
    const ids = new Set<string>([...c.m.users.keys(), ...Object.keys(policy.people)]);
    for (const p of this.deps.orgs.members(orgId)) ids.add(p.id);
    const providers = new Set<string>([...c.m.providers.keys(), ...Object.keys(policy.providers)]);
    const mine = of(userId);
    return {
      // What other people's limits are is the admins' to read; one's own limit is one's own.
      policy: admin ? policy : { ...NO_SPEND_POLICY, person: this.capFor(policy, userId) },
      canManage: admin,
      day: c.day,
      month: c.month,
      workspace: use(policy.workspace, c.d.total, c.m.total),
      mine: { day: mine.day, month: mine.month },
      people: admin
        ? [...ids]
            .map(of)
            .sort((a, b) => b.month.used - a.month.used || a.name.localeCompare(b.name))
        : [],
      providers: admin
        ? [...providers].sort().map((provider) => ({
            provider,
            ...use(
              policy.providers[provider] ?? NO_CAP,
              c.d.providers.get(provider) ?? 0,
              c.m.providers.get(provider) ?? 0,
            ),
          }))
        : [],
    };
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
  ): { due: SessionRef[]; exempt: SessionRef[]; all: number } {
    const { days } = this.retention(orgId);
    const refs = this.sessions(orgId);
    const due: SessionRef[] = [];
    const exempt: SessionRef[] = [];
    if (days === null) return { due, exempt, all: refs.length };
    const o = this.org(orgId);
    for (const ref of refs) {
      const last = o.seen[ref.sessionId];
      if (last === undefined || now - last < days * DAY_MS) continue;
      (this.waiting(ref) ? exempt : due).push(ref);
    }
    return { due, exempt, all: refs.length };
  }

  retentionView(orgId: string, admin: boolean): RetentionView {
    const { days } = this.retention(orgId);
    const now = this.now();
    const { due, exempt, all } = this.overdue(orgId, now);
    const swept = this.org(orgId).sweptAt;
    return {
      days,
      canManage: admin,
      nextSweepAt: days === null ? null : Math.max(now, (swept || now) + RETENTION_SWEEP_MS),
      sessions: all,
      due: due.length,
      exempt: exempt.length,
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
    for (const row of this.rowsOfSession(orgId, ref))
      o.kept.push({ ...emptiedRow(row, mark), id: `gone:${now.toString(36)}:${row.id}` });
    this.deps.removeSession(ref.projectId, sessionId);
    this.deps.store.deleteLog("session", sessionId);
    rmSync(sessionDir(this.deps.root, sessionId), { recursive: true, force: true });
    delete o.stamps[sessionId];
    delete o.seen[sessionId];
    this.cache.delete(sessionId);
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
