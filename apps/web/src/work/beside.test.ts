/**
 * What sits beside a session's files in the Work panel (beside.ts): which events make a
 * connected document or a code run, and how the stream words a run.
 */
import type { SessionEvent } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { describeCall } from "../stream/blocks.js";
import {
  besideOf,
  codePath,
  codeRuns,
  connectedPath,
  connectedRows,
  PROVIDER_CODE_TOOL,
  providerWord,
  safeLink,
} from "./beside.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

let seq = 0;
const ev = (kind: string, payload: Record<string, unknown>): SessionEvent =>
  ({
    id: `e${++seq}`,
    prev: null,
    seq,
    branch: "main",
    ts: seq,
    actor: "agent",
    kind,
    payload,
  }) as unknown as SessionEvent;

const doc = (hash: string, title: string) => ({
  title,
  uri: `https://docs.example.com/${title}`,
  hash,
  chars: 10,
  cut: false,
  at: "2026-12-04T10:00:00.000Z",
});

describe("connected documents", () => {
  it("lists what the log names, newest first, one row per text", () => {
    const events = [
      ev("agent.tool.completed", {
        turn: 1,
        result: {
          callId: "c1",
          ok: true,
          output: "…",
          connector: { id: "cn1", owner: null, label: "Drive" },
          documents: [doc(HASH_A, "Plan")],
        },
      }),
      ev("agent.tool.completed", {
        turn: 2,
        result: {
          callId: "c2",
          ok: true,
          output: "…",
          connector: { id: "cn2", owner: "ana", label: "Ana's Notes" },
          documents: [doc(HASH_B, "Offer"), doc(HASH_A, "Plan")],
        },
      }),
    ];
    const rows = connectedRows(events);
    expect(rows.map((r) => [r.title, r.connector, r.personal, r.turn])).toEqual([
      // The same text read again is one row, with its newest reading.
      ["Plan", "Ana's Notes", true, 2],
      ["Offer", "Ana's Notes", true, 2],
    ]);
  });

  it("lists nothing for a reader the result was withheld from", () => {
    // The server takes `documents` off a result a person may not read (connectors.ts).
    const events = [
      ev("agent.tool.completed", {
        turn: 1,
        result: {
          callId: "c1",
          ok: true,
          output: "From Ana's Notes, which is not shared with you.",
          connector: { id: "cn2", owner: "ana", label: "Ana's Notes" },
          withheld: "Ana's Notes",
        },
      }),
    ];
    expect(connectedRows(events)).toEqual([]);
  });

  it("follows only an http or https source link", () => {
    expect(safeLink("https://docs.example.com/d/1")).toBe("https://docs.example.com/d/1");
    expect(safeLink("javascript:alert(1)")).toBeNull();
    expect(safeLink("notion://page/1")).toBeNull();
    expect(safeLink("")).toBeNull();
  });
});

describe("code the provider ran", () => {
  const call = (id: string, code: string) => ({
    id,
    name: PROVIDER_CODE_TOOL,
    risk: "exec",
    args: { provider: "anthropic", tool: "bash_code_execution", code, input: {} },
  });

  it("pairs each run with its output, and says when none came back yet", () => {
    const events = [
      ev("agent.tool.requested", { turn: 1, call: call("x1", "print(6*7)") }),
      ev("agent.tool.requested", { turn: 1, call: call("x2", "sleep 5") }),
      ev("agent.tool.requested", {
        turn: 1,
        call: { id: "w1", name: "workspace.write", risk: "write", args: { path: "a" } },
      }),
      ev("agent.tool.completed", { turn: 1, result: { callId: "x1", ok: true, output: "42" } }),
      ev("agent.tool.completed", { turn: 1, result: { callId: "w1", ok: true, output: "ok" } }),
    ];
    expect(codeRuns(events).map((r) => [r.id, r.code, r.ok, r.output])).toEqual([
      ["x1", "print(6*7)", true, "42"],
      ["x2", "sleep 5", null, ""],
    ]);
  });

  it("is worded in the stream by where it ran and its first line", () => {
    const d = describeCall(call("x1", "python3 sum.py\nprint(1)") as never);
    expect(d.done).toBe("Ran code at Anthropic: python3 sum.py");
    expect(d.tried).toBe("Run code at Anthropic: python3 sum.py");
    expect(providerWord("stand-in")).toBe("the demo stand-in");
    expect(providerWord("")).toBe("the model provider");
  });
});

describe("the panel's address", () => {
  it("tells a connected document and a code run from a workspace file", () => {
    expect(besideOf(connectedPath(HASH_A))).toEqual({ kind: "connected", id: HASH_A });
    expect(besideOf(codePath("srvtoolu_1/a b"))).toEqual({ kind: "code", id: "srvtoolu_1/a b" });
    expect(besideOf("docs/guide.md")).toBeNull();
    expect(besideOf("connected/plan.md")).toBeNull();
    expect(besideOf(null)).toBeNull();
  });
});
