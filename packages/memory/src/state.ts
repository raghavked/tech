import { Draft } from "@henosis/kernel";
import type { MemoryEntry, MemoryEvent, MemoryPolicy } from "./events.js";
import { DEFAULT_MEMORY_POLICY } from "./events.js";

/** One recorded read of an entry: who took it into context, at which ledger seq and wall-clock ms. */
export interface MemoryRead {
  by: string;
  seq: number;
  /** Wall clock in ms, or null for a read journaled before the log carried one. */
  at: number | null;
}

/** How many reads an entry keeps, newest last; older ones are counted in `reads` only. */
export const READ_LOG_KEEP = 32;

export interface EntryRecord extends MemoryEntry {
  seq: number;
  status: "active" | "superseded" | "retracted" | "folded" | "redacted";
  /** Ledger seq of the last recorded read; used for staleness. */
  lastReadSeq: number;
  reads: number;
  /** Wall clock of the last read, or null when no read carried one. */
  lastReadAt: number | null;
  /** Distinct readers (session ids, people, "api"), first read first. */
  readBy: string[];
  /** The newest reads, oldest first, at most READ_LOG_KEEP. */
  readLog: MemoryRead[];
}

export interface MemoryConflict {
  id: string;
  key: string;
  scopeKey: string;
  entryIds: string[];
  resolved: boolean;
  winnerId: string | null;
  note: string;
  seq: number;
}

export interface MemoryState {
  orgId: string;
  policy: MemoryPolicy;
  head: string | null;
  seq: number;
  entries: Record<string, EntryRecord>;
  conflicts: Record<string, MemoryConflict>;
  compactions: {
    scopeKey: string;
    level: number;
    summaryId: string;
    folded: number;
    seq: number;
  }[];
}

export function initialMemoryState(): MemoryState {
  return {
    orgId: "",
    policy: DEFAULT_MEMORY_POLICY,
    head: null,
    seq: -1,
    entries: {},
    conflicts: {},
    compactions: [],
  };
}

/** Fold one event. Returns a new state; the input is not changed and shares what the event left alone. */
export function reduceMemory(prev: MemoryState, e: MemoryEvent): MemoryState {
  return applyMemory(new Draft(), prev, e);
}

/**
 * One event through a draft (kernel `Draft`): `reduceMemory` gives each event its own, so the
 * state before stays as it was; `foldMemory` gives a whole ledger one, so n events cost one
 * copy of what they touch, not n copies of the state.
 */
function applyMemory(d: Draft, prev: MemoryState, e: MemoryEvent): MemoryState {
  const s = d.own(prev);
  s.head = e.id;
  s.seq = e.seq;
  /** Set an entry's status when `when` holds for the status it has; only then is it copied. */
  const restatus = (
    id: string,
    when: (status: EntryRecord["status"]) => boolean,
    to: EntryRecord["status"],
  ): void => {
    const t = s.entries[id];
    if (t && when(t.status)) d.at(d.at(s, "entries"), id).status = to;
  };
  switch (e.kind) {
    case "memory.created":
      s.orgId = e.payload.orgId;
      s.policy = e.payload.policy;
      break;
    case "memory.appended": {
      const entry = e.payload.entry;
      d.at(s, "entries")[entry.id] = d.fresh({
        ...entry,
        seq: e.seq,
        status: "active",
        lastReadSeq: e.seq,
        reads: 0,
        lastReadAt: null,
        readBy: [],
        readLog: [],
      });
      for (const id of entry.supersedes) restatus(id, (st) => st === "active", "superseded");
      if (entry.kind === "retraction" && entry.retracts)
        restatus(entry.retracts, (st) => st === "active" || st === "superseded", "retracted");
      break;
    }
    case "memory.conflict.opened":
      d.at(s, "conflicts")[e.payload.conflictId] = d.fresh({
        id: e.payload.conflictId,
        key: e.payload.key,
        scopeKey: e.payload.scopeKey,
        entryIds: e.payload.entryIds,
        resolved: false,
        winnerId: null,
        note: "",
        seq: e.seq,
      });
      break;
    case "memory.conflict.resolved": {
      if (!s.conflicts[e.payload.conflictId]) break;
      const c = d.at(d.at(s, "conflicts"), e.payload.conflictId);
      c.resolved = true;
      c.winnerId = e.payload.winnerId;
      c.note = e.payload.note;
      const winner = e.payload.winnerId;
      if (winner)
        for (const id of c.entryIds)
          if (id !== winner) restatus(id, (st) => st === "active", "superseded");
      break;
    }
    case "memory.compacted":
      for (const id of e.payload.folded) restatus(id, (st) => st === "active", "folded");
      d.at(s, "compactions").push({
        scopeKey: e.payload.scopeKey,
        level: e.payload.level,
        summaryId: e.payload.summaryId,
        folded: e.payload.folded.length,
        seq: e.seq,
      });
      break;
    case "memory.redacted": {
      if (!s.entries[e.payload.entryId]) break;
      const t = d.at(d.at(s, "entries"), e.payload.entryId);
      t.content = "[redacted]";
      t.status = "redacted";
      break;
    }
    case "memory.read": {
      const at = e.payload.at ?? null;
      for (const id of e.payload.entryIds) {
        if (!s.entries[id]) continue;
        const t = d.at(d.at(s, "entries"), id);
        t.lastReadSeq = e.seq;
        t.reads += 1;
        if (at !== null) t.lastReadAt = at;
        // Ledgers folded before the read log existed lack these fields.
        if (!t.readBy) t.readBy = d.fresh([]);
        if (!t.readLog) t.readLog = d.fresh([]);
        if (!t.readBy.includes(e.payload.by)) d.at(t, "readBy").push(e.payload.by);
        const log = d.at(t, "readLog");
        log.push({ by: e.payload.by, seq: e.seq, at });
        if (log.length > READ_LOG_KEEP) log.splice(0, log.length - READ_LOG_KEEP);
      }
      break;
    }
  }
  return s;
}

/** Fold a ledger, onto `from` when given (which is not changed). One draft for the whole ledger. */
export function foldMemory(events: readonly MemoryEvent[], from?: MemoryState): MemoryState {
  const d = new Draft();
  let s = from ?? initialMemoryState();
  for (const e of events) s = applyMemory(d, s, e);
  return s;
}

export function activeEntries(s: MemoryState): EntryRecord[] {
  return Object.values(s.entries).filter(
    (x) => x.status === "active" && x.kind !== "retraction" && x.kind !== "conflict",
  );
}
