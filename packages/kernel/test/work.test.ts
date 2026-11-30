import type { Actor } from "@henosis/protocol";
import { DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { resumeFacts } from "../src/brief.js";
import { KernelError, Session } from "../src/session.js";
import {
  blobHashesOf,
  fileKind,
  lastWrites,
  MAX_EDIT_CHARS,
  netChanges,
  parsePassageRef,
  passageRef,
  scopeOfPath,
  workHistory,
  workspacePath,
} from "../src/work.js";
import { blobHash } from "../src/workspace.js";

const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bo: Actor = { id: "bo", kind: "human", name: "Bo" };
const cy: Actor = { id: "cy", kind: "human", name: "Cy" };
const agent: Actor = { id: "agent", kind: "agent", name: "Ana's agent" };

function session(planFirst = false): Session {
  const s = Session.create("s1", "Work", { ...DEFAULT_SESSION_POLICY, planFirst });
  s.join("main", ana, "owner");
  s.join("main", bo, "contributor");
  s.join("main", cy, "observer");
  s.join("main", agent, "contributor");
  return s;
}

/** The code a refused command carries, or "ok". */
function codeOf(fn: () => unknown): string {
  try {
    fn();
    return "ok";
  } catch (err) {
    return err instanceof KernelError ? err.code : `threw ${String(err)}`;
  }
}

describe("a person's write (Session.edit)", () => {
  it("records the write in the person's name, on the branch they are on", () => {
    const s = session();
    const e = s.edit("main", "bo", "docs/guide.md", "# Guide\n");
    expect(e?.kind).toBe("workspace.changed");
    expect(e?.actor).toBe("bo");
    expect(s.readFile("main", "docs/guide.md")).toBe("# Guide\n");
    // The log is the record: the change replays with its author.
    const [c] = workHistory(s.events("main"));
    expect(c).toMatchObject({
      path: "docs/guide.md",
      by: { id: "bo", name: "Bo", kind: "human" },
      before: null,
      after: blobHash("# Guide\n"),
      via: "write",
      directive: null,
    });
    expect(s.log.verify()).toEqual({ ok: true });
  });

  it("lets a contributor write and refuses an observer, a stranger and the agent", () => {
    const s = session();
    expect(codeOf(() => s.edit("main", "bo", "a.md", "x"))).toBe("ok");
    expect(codeOf(() => s.edit("main", "cy", "a.md", "y"))).toBe("unauthorized");
    expect(codeOf(() => s.edit("main", "dee", "a.md", "y"))).toBe("unauthorized");
    expect(codeOf(() => s.edit("main", "agent", "a.md", "y"))).toBe("unauthorized");
    expect(s.readFile("main", "a.md")).toBe("x");
    // An observer who is promoted may write.
    s.setRole("main", "ana", "cy", "contributor");
    expect(codeOf(() => s.edit("main", "cy", "a.md", "y"))).toBe("ok");
  });

  it("refuses a path outside the workspace and a file past the size an edit holds", () => {
    const s = session();
    for (const bad of ["../etc/passwd", "/etc/passwd", "a/../../b", "a//b/../c", "", "dir/"])
      expect(codeOf(() => s.edit("main", "bo", bad, "x"))).toBe("invalid");
    expect(codeOf(() => s.edit("main", "bo", "big.md", "x".repeat(MAX_EDIT_CHARS + 1)))).toBe(
      "invalid",
    );
    expect(Object.keys(s.state("main").workspace)).toEqual([]);
  });

  it("refuses an edit made from a version the file has moved on from", () => {
    const s = session();
    s.edit("main", "bo", "a.md", "one");
    const opened = blobHash("one");
    // The agent rewrites the file while Bo is still typing.
    s.writeFile("main", "agent", "a.md", "two");
    expect(codeOf(() => s.edit("main", "bo", "a.md", "bo's version", opened))).toBe("conflict");
    expect(s.readFile("main", "a.md")).toBe("two");
    // From the version that is there, it goes through; so does a new file declared as new.
    expect(codeOf(() => s.edit("main", "bo", "a.md", "three", blobHash("two")))).toBe("ok");
    expect(codeOf(() => s.edit("main", "bo", "new.md", "x", null))).toBe("ok");
    expect(codeOf(() => s.edit("main", "bo", "new.md", "y", null))).toBe("conflict");
  });

  it("writes nothing when the content is what the file already holds", () => {
    const s = session();
    s.edit("main", "bo", "a.md", "same");
    const seq = s.state("main").seq;
    expect(s.edit("main", "bo", "a.md", "same")).toBeNull();
    expect(s.state("main").seq).toBe(seq);
  });

  it("stays on its branch: an edit on a fork does not touch main", () => {
    const s = session();
    s.edit("main", "bo", "a.md", "main");
    s.fork("main", "bo", "try/words");
    s.edit("try/words", "bo", "a.md", "fork");
    expect(s.readFile("main", "a.md")).toBe("main");
    expect(s.readFile("try/words", "a.md")).toBe("fork");
    // The fork's history is main's up to the fork point, then its own.
    expect(workHistory(s.events("try/words")).map((c) => c.after)).toEqual([
      blobHash("main"),
      blobHash("fork"),
    ]);
  });
});

describe("workHistory", () => {
  it("names the turn, the plan step and the direction behind the agent's write", () => {
    const s = session(true);
    const d = s.directive("main", "ana", { text: "Write the onboarding guide" });
    s.turnStarted("main", "agent");
    const plan = s.proposePlan("main", "agent", {
      steps: [{ title: "Write the guide" }, { title: "Read it back" }],
    });
    const planId = plan.kind === "plan.proposed" ? plan.payload.planId : "";
    s.decidePlan("main", "ana", planId, "approved");
    s.startStep("main", "agent", planId, "s1");
    s.writeFile("main", "agent", "docs/guide.md", "# Guide\n\nDraft.\n");
    s.turnEnded("main", "agent", "done", "wrote the guide");
    // Between turns Bo edits the document himself.
    s.edit("main", "bo", "docs/guide.md", "# Guide\n\nBo's line.\n");
    s.directive("main", "bo", { text: "Shorter", scope: "docs/guide.md" });
    s.turnStarted("main", "agent");
    s.startStep("main", "agent", planId, "s2");
    s.writeFile("main", "agent", "docs/guide.md", "# Guide\n");
    s.deleteFile("main", "agent", "docs/guide.md");

    const h = workHistory(s.events("main"));
    expect(h.map((c) => [c.by.id, c.turn, c.before !== null, c.after !== null])).toEqual([
      ["agent", 1, false, true],
      ["bo", 1, true, true],
      ["agent", 2, true, true],
      ["agent", 2, true, false],
    ]);
    expect(h[0]?.step).toEqual({ planId, index: 0, of: 2, title: "Write the guide" });
    expect(h[0]?.directive).toMatchObject({
      id: d.kind === "directive.submitted" ? d.payload.directiveId : "",
      author: "ana",
      text: "Write the onboarding guide",
    });
    // A person's own edit has no step and no direction: they did it.
    expect(h[1]?.step).toBeNull();
    expect(h[1]?.directive).toBeNull();
    expect(h[2]?.step?.title).toBe("Read it back");
    expect(h[2]?.directive).toMatchObject({ author: "bo", scope: "docs/guide.md" });
    // Each change's `before` is the change before it: the chain a diff reads.
    expect(h[1]?.before).toBe(h[0]?.after);
    expect(h[2]?.before).toBe(h[1]?.after);
    expect(lastWrites(h).get("docs/guide.md")?.after).toBeNull();
  });

  it("reads a united branch as changes by whoever united it", () => {
    const s = session();
    s.edit("main", "ana", "a.md", "one\ntwo");
    s.fork("main", "ana", "try/b");
    s.edit("try/b", "ana", "b.md", "new on the branch");
    s.merge("main", "ana", "try/b");
    const merged = workHistory(s.events("main")).filter((c) => c.via === "merge");
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ path: "b.md", source: "try/b", by: { id: "ana" } });
  });

  it("folds a span to its net effect per file, and lists every blob a reader may ask for", () => {
    const s = session();
    s.edit("main", "bo", "a.md", "1");
    s.edit("main", "bo", "a.md", "2");
    s.edit("main", "bo", "b.md", "x");
    s.edit("main", "bo", "c.md", "made");
    s.deleteFile("main", "bo", "c.md");
    const h = workHistory(s.events("main"));
    const net = netChanges(h);
    // c.md was made and removed inside the span: it ends as it began.
    expect(net.map((c) => [c.path, c.before, c.after])).toEqual([
      ["a.md", null, blobHash("2")],
      ["b.md", null, blobHash("x")],
    ]);
    expect([...blobHashesOf(s.events("main"))].sort()).toEqual(
      [blobHash("1"), blobHash("2"), blobHash("x"), blobHash("made")].sort(),
    );
  });
});

describe("the small formats", () => {
  it("says what kind of thing a path is", () => {
    expect(fileKind("docs/onboarding_guide.md")).toBe("document");
    expect(fileKind("PLAN.md")).toBe("document");
    expect(fileKind("site/index.html")).toBe("page");
    expect(fileKind("src/app.mjs")).toBe("code");
    expect(fileKind("styles/site.css")).toBe("code");
    expect(fileKind("data/rows.json")).toBe("data");
    expect(fileKind(".deployments/production.log")).toBe("text");
    expect(fileKind("Makefile")).toBe("text");
  });

  it("accepts a workspace path and refuses anything that leaves the workspace", () => {
    expect(workspacePath("docs/guide.md")).toBe("docs/guide.md");
    expect(workspacePath("docs\\guide.md")).toBe("docs/guide.md");
    expect(workspacePath(".deployments/production.log")).toBe(".deployments/production.log");
    for (const bad of ["", "/abs", "../up", "a/../b", "a/./b", "C:/x", "a\u0000b", "dir/", 7])
      expect(workspacePath(bad)).toBeNull();
    expect(workspacePath("x".repeat(241))).toBeNull();
  });

  it("writes a passage reference a person can read and reads it back", () => {
    const text = passageRef({
      intent: "change",
      path: "docs/guide.md",
      from: 12,
      to: 13,
      text: "Ask for access on day one.\nThe tracker is where work lives.",
    });
    expect(text).toBe(
      "Change docs/guide.md, lines 12 to 13:\n> Ask for access on day one.\n> The tracker is where work lives.\n\n",
    );
    expect(parsePassageRef(`${text}Name the tracker.`)).toEqual({
      intent: "change",
      path: "docs/guide.md",
      from: 12,
      to: 13,
      text: "Ask for access on day one.\nThe tracker is where work lives.",
      note: "Name the tracker.",
    });
    const ask = passageRef({ intent: "ask", path: "a b.md", from: 3, to: 3, text: "Why?" });
    expect(ask).toBe("About a b.md, line 3:\n> Why?\n\n");
    expect(parsePassageRef(ask)).toMatchObject({ intent: "ask", path: "a b.md", from: 3, to: 3 });
    expect(parsePassageRef("Make it shorter")).toBeNull();
  });

  it("keeps a direction's scope within what a scope may hold", () => {
    expect(scopeOfPath("docs/guide.md")).toBe("docs/guide.md");
    const long = `${"deep/".repeat(20)}file.md`;
    expect(scopeOfPath(long)).toHaveLength(64);
    expect(scopeOfPath(long).endsWith("file.md")).toBe(true);
  });
});

describe("resumeFacts", () => {
  it("says where a session was left, from what the brief counts", () => {
    const s = session();
    expect(resumeFacts(s.state("main"))).toMatchObject({ turn: 0, status: "idle", goal: null });
    s.directive("main", "ana", { text: "Write the onboarding guide" });
    s.turnStarted("main", "agent");
    s.writeFile("main", "agent", "docs/guide.md", "# Guide\n");
    s.turnEnded("main", "agent", "done", "DONE Done: document written.\nMore.");
    s.requestHandoff("main", "ana", "bo");
    expect(resumeFacts(s.state("main"))).toEqual({
      status: "idle",
      turn: 1,
      goal: "Write the onboarding guide",
      last: "Done: document written.",
      open: 1,
      files: 1,
    });
  });
});
