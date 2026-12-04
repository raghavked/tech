/**
 * What is kept of a session's audit rows once they were derived from its log, so the rows
 * themselves need not be: a few figures that say whether a question can match any of them,
 * how many it matches when that can be said without the rows, and where they fall in time.
 * A page of the trail then derives the rows of the sessions that can be on it and counts the
 * rest from here; the rows of a few sessions are kept by `RowsKept`, never the whole trail.
 */
import { type AuditQuery, type AuditRow, changedSomething, compareRows } from "./audit.js";

export interface RowsIndex {
  /** What the rows were derived from: where the log stood (governance.ts). */
  key: string;
  projectId: string;
  sessionId: string;
  count: number;
  /** The earliest and the latest time among the rows that have one. */
  minAt: number;
  maxAt: number;
  /** Rows without a time (a log from before turns were clocked). */
  untimed: number;
  /** How many rows each person asked for. */
  people: Record<string, number>;
  /** Rows by kind and agent name (`kind`, a tab, the name in lower case). */
  agents: Record<string, number>;
  actions: Record<string, number>;
  destinations: string[];
  changed: number;
  /** False when a row names another project or session than its own: nothing is counted from here then. */
  uniform: boolean;
}

export function indexRows(
  key: string,
  projectId: string,
  sessionId: string,
  rows: readonly AuditRow[],
): RowsIndex {
  const index: RowsIndex = {
    key,
    projectId,
    sessionId,
    count: rows.length,
    minAt: Number.POSITIVE_INFINITY,
    maxAt: Number.NEGATIVE_INFINITY,
    untimed: 0,
    people: {},
    agents: {},
    actions: {},
    destinations: [],
    changed: 0,
    uniform: true,
  };
  const destinations = new Set<string>();
  for (const r of rows) {
    if (r.at === null) index.untimed += 1;
    else {
      if (r.at < index.minAt) index.minAt = r.at;
      if (r.at > index.maxAt) index.maxAt = r.at;
    }
    for (const id of new Set(r.askedBy.map((p) => p.id)))
      index.people[id] = (index.people[id] ?? 0) + 1;
    const agent = `${r.kind}\t${r.agent.toLowerCase()}`;
    index.agents[agent] = (index.agents[agent] ?? 0) + 1;
    for (const a of new Set(r.actions)) index.actions[a] = (index.actions[a] ?? 0) + 1;
    for (const d of r.destinations) destinations.add(d.toLowerCase());
    if (changedSomething(r)) index.changed += 1;
    if (r.projectId !== projectId || r.sessionId !== sessionId) index.uniform = false;
  }
  index.destinations = [...destinations];
  return index;
}

function agentCount(index: RowsIndex, agent: string): number {
  const lower = agent.toLowerCase();
  let n = 0;
  for (const [key, count] of Object.entries(index.agents)) {
    const [kind, name] = key.split("\t");
    if (kind === agent || name === lower) n += count;
  }
  return n;
}

/**
 * Whether any row of the session can match the question and follow `after`. False only when
 * none can; true is no promise that one does.
 */
export function indexMayMatch(
  index: RowsIndex,
  q: AuditQuery,
  after: AuditRow | null = null,
): boolean {
  if (index.count === 0) return false;
  if (!index.uniform) return true;
  if (q.project && index.projectId !== q.project) return false;
  if (q.session && index.sessionId !== q.session) return false;
  // A row without a time matches no date; the others lie between the two ends.
  if (q.from !== undefined && !(index.maxAt >= q.from)) return false;
  if (q.to !== undefined && !(index.minAt <= q.to)) return false;
  if (q.person && !index.people[q.person]) return false;
  if (q.agent && agentCount(index, q.agent) === 0) return false;
  if (q.action && !index.actions[q.action]) return false;
  if (q.destination) {
    const want = q.destination.toLowerCase();
    if (!index.destinations.some((d) => d.includes(want))) return false;
  }
  if (q.changed && index.changed === 0) return false;
  // Every row has a time later than `after`: all of them come before it in the trail.
  if (after && after.at !== null && index.untimed === 0 && index.minAt > after.at) return false;
  return true;
}

/**
 * How many rows of the session match the question and follow `after`, when the figures kept
 * can say so exactly; null when only the rows can.
 */
export function indexCount(
  index: RowsIndex,
  q: AuditQuery,
  after: AuditRow | null = null,
): number | null {
  if (!index.uniform) return null;
  if (after) {
    // Counted from here only when every row follows `after`: all are earlier than it.
    if (after.at === null || !(index.maxAt < after.at)) return null;
  }
  if (q.project && index.projectId !== q.project) return 0;
  if (q.session && index.sessionId !== q.session) return 0;
  if (q.from !== undefined && (index.untimed > 0 || index.minAt < q.from)) return null;
  if (q.to !== undefined && (index.untimed > 0 || index.maxAt > q.to)) return null;
  if (q.destination) return null;
  const facets = [q.person, q.agent, q.action, q.changed].filter(Boolean).length;
  if (facets > 1) return null;
  if (q.person) return index.people[q.person] ?? 0;
  if (q.agent) return agentCount(index, q.agent);
  if (q.action) return index.actions[q.action] ?? 0;
  if (q.changed) return index.changed;
  return index.count;
}

/**
 * The first `keep` rows of what it is given, in the trail's order, without holding the rest
 * (audit.ts `firstRows`, one row at a time): a row is kept only while it is among the first
 * `keep` seen so far. `after` leaves out everything up to and including that row.
 */
export class FirstRows {
  readonly rows: AuditRow[] = [];
  /** How many rows past `after` there were, kept or not. */
  total = 0;
  private readonly size: number;

  constructor(
    keep: number,
    private readonly after: AuditRow | null = null,
  ) {
    this.size = Math.max(0, Math.floor(keep));
  }

  add(row: AuditRow): void {
    if (this.after && compareRows(row, this.after) <= 0) return;
    this.total += 1;
    if (this.size === 0) return;
    const best = this.rows;
    const last = best[best.length - 1];
    if (best.length >= this.size && last && compareRows(row, last) >= 0) return;
    let lo = 0;
    let hi = best.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareRows(best[mid] as AuditRow, row) <= 0) lo = mid + 1;
      else hi = mid;
    }
    best.splice(lo, 0, row);
    if (best.length > this.size) best.pop();
  }

  /** Rows known to match and to follow `after` that cannot be among the kept: counted, not seen. */
  count(n: number): void {
    this.total += n;
  }

  /**
   * Whether no row at or before `latest` could be kept: the kept are full and every one of
   * them is later. Rows without a time sort last, so they cannot be kept then either.
   */
  cannotKeep(latest: number): boolean {
    if (this.size === 0) return true;
    if (this.rows.length < this.size) return false;
    const last = this.rows[this.rows.length - 1];
    return last !== undefined && last.at !== null && latest < last.at;
  }
}

/**
 * The derived rows of the sessions asked for last, at most `max` rows of them: the page
 * being read and the next are answered without reading a log twice, and nothing grows with
 * the trail.
 */
export class RowsKept {
  private readonly held = new Map<string, { key: string; rows: AuditRow[] }>();
  private size = 0;

  constructor(readonly max = 2000) {}

  get rows(): number {
    return this.size;
  }

  get sessions(): number {
    return this.held.size;
  }

  get(sessionId: string, key: string): AuditRow[] | null {
    const hit = this.held.get(sessionId);
    if (!hit || hit.key !== key) return null;
    // Asked for again: the last to go.
    this.held.delete(sessionId);
    this.held.set(sessionId, hit);
    return hit.rows;
  }

  set(sessionId: string, key: string, rows: AuditRow[]): void {
    this.delete(sessionId);
    // A session with more rows than all that is kept is not kept: it is derived when asked.
    if (rows.length > this.max) return;
    this.held.set(sessionId, { key, rows });
    this.size += rows.length;
    for (const [id, old] of this.held) {
      if (this.size <= this.max) break;
      if (id === sessionId) continue;
      this.held.delete(id);
      this.size -= old.rows.length;
    }
  }

  delete(sessionId: string): void {
    const old = this.held.get(sessionId);
    if (!old) return;
    this.held.delete(sessionId);
    this.size -= old.rows.length;
  }

  clear(): void {
    this.held.clear();
    this.size = 0;
  }
}
