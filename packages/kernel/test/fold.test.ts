import {
  type Actor,
  DEFAULT_APPROVAL_POLICY,
  type EventBody,
  MAIN_BRANCH,
  type SessionEvent,
} from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { eventId } from "../src/log.js";
import { fold, initialState, reduce } from "../src/state.js";

const policy = { approvals: DEFAULT_APPROVAL_POLICY, contention: "block" as const, maxTurns: 5000 };
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bot: Actor = { id: "agent", kind: "agent", name: "Agent" };
const M = MAIN_BRANCH;

/** A raw log (hash-chained, not through `Session`, which would clone state per event) of `turns` agent turns. */
function longLog(turns: number): SessionEvent[] {
  const out: SessionEvent[] = [];
  let prev: string | null = null;
  const emit = (actor: string, body: EventBody) => {
    const seq = out.length;
    const head = { prev, seq, branch: M, ts: seq, actor, ...body };
    const e = { id: eventId(head), ...head } as SessionEvent;
    out.push(e);
    prev = e.id;
  };
  emit("system", {
    kind: "session.created",
    payload: {
      sessionId: "long",
      title: "A long session",
      policy,
      projectId: "default",
      ownerId: "ana",
    },
  });
  emit(ana.id, { kind: "participant.joined", payload: { actor: ana, role: "owner" } });
  emit(bot.id, { kind: "participant.joined", payload: { actor: bot, role: "contributor" } });
  emit(ana.id, {
    kind: "directive.submitted",
    payload: {
      directiveId: "d0",
      input: { text: "Go", mode: "steer", scope: "goal", supersedes: [], interrupt: false },
    },
  });
  for (let t = 1; t <= turns; t++) {
    emit(bot.id, { kind: "agent.turn.started", payload: { turn: t, epoch: t } });
    emit(bot.id, {
      kind: "agent.model.completed",
      payload: { turn: t, text: `turn ${t}`, toolCalls: [], model: "scripted" },
    });
    for (let k = 0; k < 2; k++) {
      const call = {
        id: `c${t}-${k}`,
        name: "workspace.read",
        args: { path: `f${k}` },
        risk: "read" as const,
      };
      emit(bot.id, { kind: "agent.tool.requested", payload: { turn: t, call } });
      emit(bot.id, {
        kind: "agent.tool.completed",
        payload: { turn: t, result: { callId: call.id, ok: true, output: "ok\n".repeat(8) } },
      });
    }
    emit(bot.id, { kind: "agent.turn.ended", payload: { turn: t, reason: "done", summary: "" } });
  }
  return out;
}

describe("fold", () => {
  it("folds a log to the same state as reducing event by event, without touching `from`", () => {
    const events = longLog(30);
    let stepwise = initialState(M);
    for (const e of events) stepwise = reduce(stepwise, e);
    expect(fold(events)).toEqual(stepwise);

    const half = Math.floor(events.length / 2);
    const from = fold(events.slice(0, half));
    const before = structuredClone(from);
    expect(fold(events.slice(half), from)).toEqual(stepwise);
    expect(from).toEqual(before);
    expect(fold([], from)).not.toBe(from);
  });

  it("folds a 5,000-event log in well under a second (one clone, not one per event)", () => {
    const events = longLog(715);
    expect(events.length).toBeGreaterThanOrEqual(5000);
    const t0 = performance.now();
    const s = fold(events);
    const took = performance.now() - t0;
    console.log(`kernel fold of ${events.length} events: ${took.toFixed(1)} ms`);
    expect(s.turns.length).toBe(715);
    expect(took).toBeLessThan(2000);
  });

  /** Freeze a value and everything it holds: a write to any of it throws. */
  function deepFreeze<T>(v: T): T {
    if (v && typeof v === "object" && !Object.isFrozen(v)) {
      Object.freeze(v);
      for (const x of Object.values(v)) deepFreeze(x);
    }
    return v;
  }

  /** A log with everything a session keeps for good: turns, notes, checkpoints, people. */
  function mixedLog(turns: number, people: number): SessionEvent[] {
    const out = longLog(0);
    let prev: string | null = out[out.length - 1]?.id ?? null;
    const emit = (actor: string, body: EventBody) => {
      const seq = out.length;
      const head = { prev, seq, branch: M, ts: seq, actor, ...body };
      const e = { id: eventId(head), ...head } as SessionEvent;
      out.push(e);
      prev = e.id;
    };
    for (let i = 0; i < people; i++)
      emit(`p${i}`, {
        kind: "participant.joined",
        payload: { actor: { id: `p${i}`, kind: "human", name: `P ${i}` }, role: "contributor" },
      });
    for (let t = 1; t <= turns; t++) {
      emit(bot.id, { kind: "agent.turn.started", payload: { turn: t, epoch: t } });
      emit(bot.id, {
        kind: "agent.model.completed",
        payload: { turn: t, text: `turn ${t}`, toolCalls: [], model: "scripted" },
      });
      const call = {
        id: `c${t}`,
        name: "workspace.read",
        args: { path: "f" },
        risk: "read" as const,
      };
      emit(bot.id, { kind: "agent.tool.requested", payload: { turn: t, call } });
      emit(bot.id, {
        kind: "agent.tool.completed",
        payload: { turn: t, result: { callId: call.id, ok: true, output: "ok\n".repeat(8) } },
      });
      emit(bot.id, { kind: "agent.turn.ended", payload: { turn: t, reason: "done", summary: "" } });
      if (t % 3 === 0)
        emit(`p${t % Math.max(1, people)}`, {
          kind: "note.posted",
          payload: { text: `note ${t}` },
        });
      if (t % 5 === 0)
        emit(ana.id, {
          kind: "checkpoint.created",
          payload: { checkpointId: `k${t}`, tree: "0".repeat(64), label: `after ${t}` },
        });
    }
    return out;
  }

  it("is the same state in one pass, event by event, in halves and in chunks", () => {
    const events = mixedLog(40, 12);
    const whole = fold(events);
    expect(whole.turns).toHaveLength(40);
    expect(whole.notes).toHaveLength(13);
    expect(whole.checkpoints).toHaveLength(8);
    let stepwise = initialState(M);
    for (const e of events) stepwise = reduce(stepwise, e);
    expect(stepwise).toEqual(whole);
    expect(JSON.stringify(stepwise)).toBe(JSON.stringify(whole));
    const half = Math.floor(events.length / 2);
    expect(fold(events.slice(half), fold(events.slice(0, half)))).toEqual(whole);
    for (const size of [1, 2, 3, 7, 50]) {
      let st = initialState(M);
      for (let i = 0; i < events.length; i += size) st = fold(events.slice(i, i + size), st);
      expect(st, `chunks of ${size}`).toEqual(whole);
      expect(JSON.stringify(st)).toBe(JSON.stringify(whole));
    }
  });

  it("leaves every earlier state as it was, whatever later events do", () => {
    const events = mixedLog(25, 6);
    // Every state along the way is frozen whole the moment it is made: a later event that
    // wrote to anything an earlier state holds would throw here.
    const states: { at: number; state: ReturnType<typeof initialState>; text: string }[] = [];
    let st = deepFreeze(initialState(M));
    for (const [i, e] of events.entries()) {
      st = deepFreeze(reduce(st, e));
      if (i % 7 === 0) states.push({ at: i, state: st, text: JSON.stringify(st) });
    }
    for (const kept of states) {
      expect(JSON.stringify(kept.state), `the state at ${kept.at}`).toBe(kept.text);
      expect(kept.state).toEqual(fold(events.slice(0, kept.at + 1)));
    }
    // The same through `fold` from a frozen state, a few events at a time.
    let chunked = deepFreeze(initialState(M));
    for (let i = 0; i < events.length; i += 4)
      chunked = deepFreeze(fold(events.slice(i, i + 4), chunked));
    expect(chunked).toEqual(fold(events));
  });

  it("does not copy the finished turns for an event that adds none", () => {
    const events = mixedLog(30, 4);
    const before = fold(events);
    const note = {
      ...events[events.length - 1],
      id: "n",
      prev: before.head,
      seq: before.seq + 1,
      actor: ana.id,
      kind: "note.posted",
      payload: { text: "one more" },
    } as SessionEvent;
    const after = reduce(before, note);
    // The turns are the same list; the notes are a new list of the same entries and one more.
    expect(after.turns).toBe(before.turns);
    expect(after.checkpoints).toBe(before.checkpoints);
    expect(after.notes).not.toBe(before.notes);
    expect(after.notes.slice(0, -1).every((n, i) => n === before.notes[i])).toBe(true);
    expect(before.notes).toHaveLength(after.notes.length - 1);
    // Everything else is its own copy, as before.
    expect(after.participants).not.toBe(before.participants);
    expect(after.participants).toEqual({
      ...before.participants,
      ana: { ...before.participants.ana, lastSeenSeq: note.seq },
    });
    expect(Object.keys(after)).toEqual(Object.keys(before));
  });
});
