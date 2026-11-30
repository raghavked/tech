/**
 * The scripted model on a goal that asks for a document or a page: it writes one, reads it
 * before it changes it (a person may have edited it), rewrites the passage a person quoted
 * and answers a question about one, each as events in the log.
 */
import { passageRef, Session, workHistory } from "@henosis/kernel";
import {
  type Actor,
  DEFAULT_APPROVAL_POLICY,
  DEFAULT_SESSION_POLICY,
  MAIN_BRANCH,
  type SessionPolicy,
} from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { Runner } from "../src/runner.js";
import { reviseDocument, ScriptedModel, scriptedArtifact } from "../src/scripted.js";
import { defaultTools } from "../src/tools.js";

const policy: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: DEFAULT_APPROVAL_POLICY,
  maxTurns: 40,
};
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bo: Actor = { id: "bo", kind: "human", name: "Bo" };
const bot: Actor = { id: "agent", kind: "agent", name: "Agent" };
const M = MAIN_BRANCH;
const DOC = "docs/onboarding_guide.md";

function setup(p: SessionPolicy = policy) {
  const s = Session.create("s", "Guide", p);
  s.join(M, ana, "owner");
  s.join(M, bo, "contributor");
  const r = new Runner(s, M, bot, new ScriptedModel(), defaultTools());
  return { s, r };
}

/** Where a line of the document is (1-based), by its text. */
function lineOf(content: string, text: string): number {
  const at = content.split("\n").indexOf(text);
  if (at < 0) throw new Error(`no line ${text}`);
  return at + 1;
}

describe("which goals are a document or a page", () => {
  it("reads a document or a page out of the goal, and a module out of anything else", () => {
    expect(scriptedArtifact("Write the onboarding guide")).toEqual({
      kind: "document",
      path: DOC,
      title: "Onboarding guide",
    });
    expect(scriptedArtifact("Draft a pricing memo.")).toMatchObject({
      kind: "document",
      path: "docs/pricing_memo.md",
    });
    expect(scriptedArtifact("Build a landing page for the launch")).toMatchObject({
      kind: "page",
      path: "site/index.html",
    });
    // The goals the other flows use stay modules.
    for (const goal of [
      "Build a billing page with Stripe",
      "Build a greeter for the checkout page",
      "Build a doubling helper and deploy it",
      "Add proration rows to the invoice PDF",
    ])
      expect(scriptedArtifact(goal)).toBeNull();
  });
});

describe("the scripted model writing a document", () => {
  it("writes a Markdown document for a goal that asks for one, and is done", async () => {
    const { s, r } = setup();
    s.directive(M, "ana", { text: "Write the onboarding guide" });
    await r.drive();
    const st = s.state();
    expect(st.status).toBe("idle");
    expect(Object.keys(st.workspace)).toEqual([DOC]);
    const doc = s.readFile(M, DOC) ?? "";
    expect(doc.startsWith("# Onboarding guide\n")).toBe(true);
    for (const part of ["## First day", "| Step | Who | What happens |", "```text", "]("])
      expect(doc).toContain(part);
    expect(st.turns.at(-1)?.summary).toMatch(/^DONE Done: document [0-9a-f]{12} is in /);
    // One turn, and no more until someone says something.
    expect(st.turns).toHaveLength(1);
    expect(r.shouldTurn()).toBe(false);
    // The same goal on a fresh session writes the same bytes.
    const again = setup();
    again.s.directive(M, "ana", { text: "Write the onboarding guide" });
    await again.r.drive();
    expect(again.s.readFile(M, DOC)).toBe(doc);
  });

  it("rewrites the passage a person quoted, where it stands, and nothing else", async () => {
    const { s, r } = setup();
    s.directive(M, "ana", { text: "Write the onboarding guide" });
    await r.drive();
    const before = s.readFile(M, DOC) ?? "";
    const passage = "1. Ask for access to the repository, the tracker and the team chat.";
    const line = lineOf(before, passage);
    s.directive(M, "bo", {
      text: `${passageRef({ intent: "change", path: DOC, from: line, to: line, text: passage })}Say: Ask Lee for access on your first morning.`,
      scope: DOC,
    });
    await r.drive();
    const after = s.readFile(M, DOC) ?? "";
    const was = before.split("\n");
    const is = after.split("\n");
    expect(is[line - 1]).toBe("1. Ask Lee for access on your first morning.");
    // Every other line of the document body is as it was (the notes section lists the direction).
    expect(is.slice(0, line - 1)).toEqual(was.slice(0, line - 1));
    expect(is.slice(line, lineOf(after, "## Notes from the team"))).toEqual(
      was.slice(line, lineOf(before, "## Notes from the team")),
    );
    // The goal is still the goal: a direction about a passage lands on the file's own scope.
    expect(s.state().intent.goal?.text).toBe("Write the onboarding guide");
    // The log says which direction the rewrite came from.
    const last = workHistory(s.events(M)).at(-1);
    expect(last).toMatchObject({ path: DOC, turn: 2, by: { kind: "agent" } });
    expect(last?.directive).toMatchObject({ author: "bo", scope: DOC });
    expect(s.state().turns.at(-1)?.summary.startsWith("DONE")).toBe(true);
  });

  it("reads the document before changing it, so a person's edit is kept", async () => {
    const { s, r } = setup();
    s.directive(M, "ana", { text: "Write the onboarding guide" });
    await r.drive();
    const first = s.readFile(M, DOC) ?? "";
    s.edit(M, "bo", DOC, first.replace("## First week", "## Your first week"));
    const passage = "- Rate one plan and say why in a note.";
    const edited = s.readFile(M, DOC) ?? "";
    const line = lineOf(edited, passage);
    s.directive(M, "ana", {
      text: `${passageRef({ intent: "change", path: DOC, from: line, to: line, text: passage })}Ratings are one to five.`,
      scope: DOC,
    });
    await r.drive();
    const after = s.readFile(M, DOC) ?? "";
    expect(after).toContain("## Your first week");
    expect(after).toContain("- Rate one plan and say why in a note. Ratings are one to five.");
    const calls = s
      .state()
      .turns.at(-1)
      ?.toolCalls.map((c) => c.name);
    expect(calls).toEqual(["workspace.read", "workspace.write"]);
  });

  it("answers a question about a passage in words and leaves the document alone", async () => {
    const { s, r } = setup();
    s.directive(M, "ana", { text: "Write the onboarding guide" });
    await r.drive();
    const before = s.readFile(M, DOC) ?? "";
    const passage = "- Take the baton once, with someone beside you.";
    const line = lineOf(before, passage);
    s.directive(M, "bo", {
      text: `${passageRef({ intent: "ask", path: DOC, from: line, to: line, text: passage })}Why once?`,
      scope: DOC,
    });
    await r.drive();
    const turn = s.state().turns.at(-1);
    expect(turn?.summary).toContain(`About line ${line} of ${DOC}`);
    expect(turn?.summary).toContain('is under "First week"');
    expect(turn?.toolCalls.map((c) => c.name)).toEqual(["workspace.read"]);
    expect(s.readFile(M, DOC)).toBe(before);
  });

  it("plans first when the session asks for it, then writes and reads the document back", async () => {
    const { s, r } = setup({ ...policy, planFirst: true, planApproval: { min: 1, average: 3 } });
    s.directive(M, "ana", { text: "Write the onboarding guide" });
    await r.drive();
    const plan = Object.values(s.state().plans)[0];
    expect(plan?.steps.map((st) => st.title)).toEqual([`Write ${DOC}`, "Read it back"]);
    expect(s.state().workspace).toEqual({});
    s.ratePlan(M, "ana", plan?.id ?? "", 5);
    await r.drive();
    expect(Object.keys(s.state().workspace)).toEqual([DOC]);
    expect(Object.values(s.state().plans)[0]?.status).toBe("done");
    // The write is attributed to the step it was made under.
    expect(workHistory(s.events(M))[0]?.step).toMatchObject({ index: 0, of: 2 });
  });
});

describe("the scripted model building a page", () => {
  it("writes an index with a stylesheet and a script beside it", async () => {
    const { s, r } = setup();
    s.directive(M, "ana", { text: "Build a landing page for the launch" });
    await r.drive();
    expect(Object.keys(s.state().workspace).sort()).toEqual([
      "site/app.js",
      "site/index.html",
      "site/style.css",
    ]);
    const html = s.readFile(M, "site/index.html") ?? "";
    expect(html).toContain('<link rel="stylesheet" href="style.css" />');
    expect(html).toContain('<script src="app.js"></script>');
    expect(s.state().turns.at(-1)?.summary.startsWith("DONE Done: page ")).toBe(true);
    // A direction shows up in the page on the next turn.
    s.directive(M, "bo", { text: "Mention the launch date", scope: "copy" });
    await r.drive();
    expect(s.readFile(M, "site/index.html")).toContain("<li>[copy] Mention the launch date</li>");
  });
});

describe("reviseDocument", () => {
  it("finds a passage that moved, keeps its list mark, and leaves an unknown one alone", () => {
    const doc = ["# T", "", "- one", "- two", "", "## H", "", "A line."].join("\n");
    const moved = reviseDocument(doc, [{ from: 9, to: 9, text: "- two", note: "Say: 2" }]);
    expect(moved).toEqual({ content: doc.replace("- two", "- 2"), changed: 1 });
    const heading = reviseDocument(doc, [{ from: 6, to: 6, text: "## H", note: "Say: Heading" }]);
    expect(heading.content).toContain("## Heading");
    expect(reviseDocument(doc, [{ from: 3, to: 3, text: "- gone", note: "Say: x" }])).toEqual({
      content: doc,
      changed: 0,
    });
    // A reference with nothing said after it changes nothing.
    expect(reviseDocument(doc, [{ from: 3, to: 3, text: "- one", note: "" }]).changed).toBe(0);
  });
});
