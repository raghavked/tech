#!/usr/bin/env node
/**
 * The measurement behind docs/17_performance.md, "One event on a long session": what the
 * kernel's `reduce` costs for one live event on a session of 32,000 events with 500 people in
 * it, which is what the server pays for every event it appends and the browser for every
 * event it is sent.
 *
 *   node scripts/reduce-at-size.mjs [--repo .] [--events 32000] [--people 500] [--runs 30]
 *
 * `--repo` names the checkout whose built kernel is used (`pnpm build` there first).
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const rest = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith("--")) continue;
  const next = rest[i + 1];
  if (next !== undefined && !next.startsWith("--")) args[rest[i++].slice(2)] = next;
  else args[rest[i].slice(2)] = true;
}
const repo = path.resolve(String(args.repo ?? "."));
const EVENTS = Number(args.events ?? 32000);
const PEOPLE = Number(args.people ?? 500);
const RUNS = Number(args.runs ?? 30);
const { fold, reduce, eventId } = await import(
  pathToFileURL(path.join(repo, "packages/kernel/dist/index.js")).href
);

const M = "main";
const out = [];
let prev = null;
const make = (actor, body, seq = out.length, before = prev) => {
  const head = { prev: before, seq, branch: M, ts: seq, actor, ...body };
  return { id: eventId(head), ...head };
};
const emit = (actor, body) => {
  const e = make(actor, body);
  out.push(e);
  prev = e.id;
};
emit("system", {
  kind: "session.created",
  payload: {
    sessionId: "long",
    title: "A long session",
    policy: {
      approvals: {
        read: "none",
        write: "none",
        exec: "none",
        external: "none",
        irreversible: "none",
      },
      contention: "block",
      maxTurns: 100000,
    },
    projectId: "default",
    ownerId: "p0",
  },
});
for (let i = 0; i < PEOPLE; i++)
  emit(`p${i}`, {
    kind: "participant.joined",
    payload: {
      actor: { id: `p${i}`, kind: "human", name: `Person ${i}` },
      role: i ? "contributor" : "owner",
    },
  });
emit("agent", {
  kind: "participant.joined",
  payload: { actor: { id: "agent", kind: "agent", name: "Agent" }, role: "contributor" },
});
emit("p0", {
  kind: "directive.submitted",
  payload: {
    directiveId: "d0",
    input: { text: "Go", mode: "steer", scope: "goal", supersedes: [], interrupt: false },
  },
});
for (let t = 1; out.length < EVENTS; t++) {
  emit("agent", { kind: "agent.turn.started", payload: { turn: t, epoch: t } });
  emit("agent", {
    kind: "agent.model.completed",
    payload: {
      turn: t,
      text: `Working on step ${t} of the task.`,
      toolCalls: [],
      model: "scripted",
    },
  });
  for (let k = 0; k < 2; k++) {
    const call = {
      id: `c${t}-${k}`,
      name: "workspace.read",
      args: { path: `src/f${k}.ts` },
      risk: "read",
    };
    emit("agent", { kind: "agent.tool.requested", payload: { turn: t, call } });
    emit("agent", {
      kind: "agent.tool.completed",
      payload: {
        turn: t,
        result: { callId: call.id, ok: true, output: "a line of output\n".repeat(12) },
      },
    });
  }
  emit("agent", {
    kind: "agent.turn.ended",
    payload: { turn: t, reason: "done", summary: `Step ${t} done.` },
  });
}

const state = fold(out);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const time = (body, actor = "p7") => {
  const e = make(actor, body, state.seq + 1, state.head);
  const took = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    reduce(state, e);
    took.push(performance.now() - t0);
  }
  return Math.round(median(took) * 100) / 100;
};
const turn = state.turn + 1;
const result = {
  repo,
  events: out.length,
  people: PEOPLE,
  turns: state.turns.length,
  stateMB: Math.round((JSON.stringify(state).length / 1048576) * 10) / 10,
  msPerEvent: {
    "a note": time({ kind: "note.posted", payload: { text: "looks good" } }),
    "a turn starts": time({ kind: "agent.turn.started", payload: { turn, epoch: turn } }, "agent"),
    "a tool is asked for": time(
      {
        kind: "agent.tool.requested",
        payload: {
          turn: state.turn,
          call: { id: "cx", name: "workspace.read", args: { path: "a" }, risk: "read" },
        },
      },
      "agent",
    ),
    "a person joins": time(
      {
        kind: "participant.joined",
        payload: { actor: { id: "new", kind: "human", name: "New" }, role: "contributor" },
      },
      "new",
    ),
  },
};
console.log(JSON.stringify(result, null, 2));
