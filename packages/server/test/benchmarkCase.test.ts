/**
 * A benchmark case drawn from a session's log (docs/27_benchmarks.md): the starting files are
 * the workspace as it stood when the directive was given, the required files are what the
 * approved result wrote or changed, and nothing private rides along: a file written after the
 * branch read a personal connector, or data the guard marked private, is kept by path only.
 */
import { Session, treeHash } from "@henosis/kernel";
import { type Actor, DEFAULT_SESSION_POLICY, MAIN_BRANCH, type ToolCall } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { candidateOf, caseOf, NOT_A_CASE } from "../src/benchmarks.js";
import { viewEvents } from "../src/connectors.js";

const M = MAIN_BRANCH;
const ANA: Actor = { id: "ana", kind: "human", name: "Ana" };
const AGENT: Actor = { id: "agent", kind: "agent", name: "Ana's agent" };
const USAGE = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 };

function fresh(): Session {
  const s = Session.create("s1", "Inbox notes", DEFAULT_SESSION_POLICY, {
    projectId: "p1",
    ownerId: "ana",
  });
  s.join(M, ANA, "owner");
  s.join(M, AGENT, "contributor");
  return s;
}

/** One tool call of the agent, written into the log as the runner writes it. */
function did(s: Session, call: ToolCall, result: Record<string, unknown> = {}): void {
  s.modelCompleted(M, "agent", "", [call], "some-model", USAGE);
  s.toolRequested(M, "agent", call);
  if (call.name === "workspace.write")
    s.writeFile(M, "agent", String(call.args.path), String(call.args.content));
  s.toolCompleted(M, "agent", { callId: call.id, ok: true, output: "ok", ...result });
}

const write = (id: string, path: string, content: string): ToolCall => ({
  id,
  name: "workspace.write",
  args: { path, content },
  risk: "write",
});

describe("a case from a session", () => {
  it("holds the files at the directive, the directive, and what the approved result changed", () => {
    const s = fresh();
    s.writeFile(M, "ana", "README.md", "hello\n");
    s.writeFile(M, "ana", "src/old.mjs", "export const old = 1;\n");
    const given = s.directive(M, "ana", { text: "Add the limiter Ana sketched" });
    s.directive(M, "ana", { text: "No new dependencies", mode: "constrain" });
    s.turnStarted(M, "agent");
    did(s, write("c1", "src/limiter.mjs", "export const limit = 5;\n"));
    did(s, write("c2", "src/old.mjs", "export const old = 2;\n"));
    did(
      s,
      { id: "c3", name: "shell.run", args: { command: "node", args: ["--test"] }, risk: "exec" },
      { output: "exit 0\nok 1" },
    );
    s.turnEnded(M, "agent", "done", "DONE the limiter is in");

    const read = candidateOf({ projectId: "p1", sessionId: "s1", session: s });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const c = read.candidate;
    expect(c.directiveSeq).toBe(given.seq);
    expect(c.directiveEventId).toBe(given.id);
    // The starting state is the workspace just before the directive, by its tree hash and by copy.
    expect(c.start).toEqual([
      { path: "README.md", content: "hello\n", withheld: null },
      { path: "src/old.mjs", content: "export const old = 1;\n", withheld: null },
    ]);
    expect(c.startTree).toBe(
      treeHash({
        "README.md": s.store.put("hello\n"),
        "src/old.mjs": s.store.put("export const old = 1;\n"),
      }),
    );
    // Required: what was written or changed, as approved. The untouched file is not required.
    expect(c.files).toEqual([
      { path: "src/limiter.mjs", content: "export const limit = 5;\n", withheld: null },
      { path: "src/old.mjs", content: "export const old = 2;\n", withheld: null },
    ]);
    expect(c.test).toEqual({ command: "node", args: ["--test"] });
    expect(c.constraints).toEqual(["No new dependencies"]);
    expect(c.tokens).toBe(360);
    expect(c.turns).toBe(1);
    // The default policy asks a person about a command, an external call and an irreversible one.
    expect(c.waitsOn).toEqual(["exec", "external", "irreversible"]);

    const kase = caseOf(c, { id: "watcher", name: "" }, ["Ana"]);
    expect(kase.task.directive).toBe("Add the limiter a teammate sketched");
    expect(kase.source).toMatchObject({
      projectId: "p1",
      sessionId: "s1",
      seq: given.seq,
      eventId: given.id,
      tree: c.startTree,
    });
  });

  it("says why a session is not a case", () => {
    const idle = fresh();
    expect(candidateOf({ projectId: "p1", sessionId: "s1", session: idle })).toEqual({
      ok: false,
      reason: "no_directive",
    });
    const working = fresh();
    working.directive(M, "ana", { text: "Add a limiter" });
    working.turnStarted(M, "agent");
    expect(candidateOf({ projectId: "p1", sessionId: "s1", session: working })).toEqual({
      ok: false,
      reason: "not_at_rest",
    });
    // Ended, but the agent did not call the goal done.
    working.turnEnded(M, "agent", "blocked", "stopped: the test run was denied");
    expect(candidateOf({ projectId: "p1", sessionId: "s1", session: working })).toEqual({
      ok: false,
      reason: "not_approved",
    });
    const talk = fresh();
    talk.directive(M, "ana", { text: "What is a rate limiter" });
    talk.turnStarted(M, "agent");
    talk.turnEnded(M, "agent", "done", "DONE it is a thing that limits rates");
    expect(candidateOf({ projectId: "p1", sessionId: "s1", session: talk })).toEqual({
      ok: false,
      reason: "no_files",
    });
    expect(NOT_A_CASE.no_files).toContain("wrote no files");
  });

  it("keeps a file written after private data was read by its path only", () => {
    const s = fresh();
    s.directive(M, "ana", { text: "Summarise the inbox into notes" });
    s.turnStarted(M, "agent");
    did(s, write("c1", "outline.md", "# Notes\n"));
    // Team memory answered with one of Ana's private entries: the guard marks the branch.
    did(
      s,
      { id: "c2", name: "memory.recall", args: { query: "inbox" }, risk: "read" },
      { output: "the launch word is zebra-quartz", private: ["Ana's private memory"] },
    );
    did(s, write("c3", "notes.md", "The launch word is zebra-quartz.\n"));
    s.turnEnded(M, "agent", "done", "DONE notes written");

    const read = candidateOf({ projectId: "p1", sessionId: "s1", session: s });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.candidate.files).toEqual([
      { path: "notes.md", content: null, withheld: "private" },
      { path: "outline.md", content: "# Notes\n", withheld: null },
    ]);
    const kase = caseOf(read.candidate, { id: "watcher", name: "" }, ["Ana"]);
    expect(JSON.stringify(kase)).not.toContain("zebra-quartz");
  });

  it("carries nothing a personal connector returned, read as nobody in particular reads the log", () => {
    const s = fresh();
    s.writeFile(M, "ana", "README.md", "hello\n");
    s.directive(M, "ana", { text: "File the ticket summary" });
    s.turnStarted(M, "agent");
    const mailbox = { id: "con_1", owner: "ana", label: "Ana's Mailbox" };
    did(
      s,
      { id: "c1", name: "mailbox.read", args: { q: "ticket" }, risk: "read" },
      { output: "From the customer: the code is PURPLE-7", connector: mailbox },
    );
    // The next model call could read that result: the log says so, and its calls are the connector's.
    const w = write("c2", "summary.md", "The customer's code is PURPLE-7.\n");
    s.modelCompleted(M, "agent", "Filing it.", [w], "some-model", USAGE, undefined, [mailbox]);
    s.toolRequested(M, "agent", w);
    s.writeFile(M, "agent", "summary.md", "The customer's code is PURPLE-7.\n");
    s.toolCompleted(M, "agent", { callId: "c2", ok: true, output: "wrote summary.md" });
    // A person's own edit afterwards is theirs to share.
    s.edit(M, "ana", "README.md", "hello, team\n");
    s.turnEnded(M, "agent", "done", "DONE filed");

    const events = viewEvents(s.events(M), () => false);
    const read = candidateOf({ projectId: "p1", sessionId: "s1", session: s, events });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.candidate.files).toEqual([
      { path: "README.md", content: "hello, team\n", withheld: null },
      { path: "summary.md", content: null, withheld: "private" },
    ]);
    const kase = caseOf(read.candidate, { id: "ana", name: "Ana" }, ["Ana"]);
    expect(JSON.stringify(kase)).not.toContain("PURPLE-7");
  });
});
