/**
 * The desk's two tools in the runner (docs/25_desk_and_followups.md): offered only where the
 * session has the hook, handed the question as the agent wrote it, and the scripted model
 * asking a named person and resting until the answer comes back as a steer.
 */
import { Session } from "@henosis/kernel";
import { type Actor, DEFAULT_SESSION_POLICY, MAIN_BRANCH } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { type DeskAccess, KNOWLEDGE_SEARCH_TOOL, PERSON_ASK_TOOL } from "../src/desk.js";
import type { Model, ModelRequest, ModelResponse } from "../src/model.js";
import { Runner } from "../src/runner.js";
import { ANSWER_SCOPE, askGoal, ScriptedModel } from "../src/scripted.js";
import { defaultTools } from "../src/tools.js";

const M = MAIN_BRANCH;
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const cy: Actor = { id: "cy", kind: "human", name: "Cy" };
const bot: Actor = { id: "agent", kind: "agent", name: "Agent" };

function session() {
  const s = Session.create("s", "Demo", { ...DEFAULT_SESSION_POLICY, maxTurns: 20 });
  s.join(M, ana, "owner");
  return s;
}

/** A desk that records what it was asked and answers as told. */
function desk(answer: (to: string, question: string) => string = () => "Asked.") {
  const asked: { to: string; question: string; turn: number }[] = [];
  const searched: string[] = [];
  const access: DeskAccess = {
    search: (query) => {
      searched.push(query);
      return "- Staging runs Postgres 16 (source: memory db.staging, org-wide, #/memory/acme)";
    },
    ask: ({ to, question, turn }) => {
      asked.push({ to, question, turn });
      return answer(to, question);
    },
  };
  return { access, asked, searched };
}

describe("the desk's tools", () => {
  it("reads a goal that asks a named person", () => {
    expect(askGoal("Ask Cy: what is the cutover date?")).toEqual({
      to: "Cy",
      question: "what is the cutover date?",
    });
    expect(askGoal("ask @bo, which region do we deploy to")).toEqual({
      to: "bo",
      question: "which region do we deploy to",
    });
    expect(askGoal("Build an invoice total function")).toBeNull();
    expect(askGoal("Ask the team")).toBeNull();
  });

  it("offers the tools only to a session that has a desk", async () => {
    const seen: string[][] = [];
    const spy: Model = {
      name: "spy",
      async complete(req: ModelRequest): Promise<ModelResponse> {
        seen.push(req.tools.map((t) => t.name));
        return { text: "nothing to do", toolCalls: [], done: true };
      },
    };
    const without = session();
    without.directive(M, "ana", { text: "say hello" });
    await new Runner(without, M, bot, spy, defaultTools()).drive();
    expect(seen[0]).not.toContain(PERSON_ASK_TOOL);
    expect(seen[0]).not.toContain(KNOWLEDGE_SEARCH_TOOL);
    const withDesk = session();
    withDesk.directive(M, "ana", { text: "say hello" });
    await new Runner(withDesk, M, bot, spy, defaultTools(), { desk: desk().access }).drive();
    expect(seen[1]).toContain(PERSON_ASK_TOOL);
    expect(seen[1]).toContain(KNOWLEDGE_SEARCH_TOOL);
    // Both are reads: neither waits on an approval nor on a plan.
    for (const name of [PERSON_ASK_TOOL, KNOWLEDGE_SEARCH_TOOL])
      expect(defaultTools().get(name)?.spec.risk).toBe("read");
  });

  it("looks the record up and hands the result to the model with its sources", async () => {
    const d = desk();
    const model: Model = {
      name: "looker",
      async complete(req: ModelRequest): Promise<ModelResponse> {
        if (req.transcript.length === 0)
          return {
            text: "Looking it up.",
            toolCalls: [
              {
                id: "k1",
                name: KNOWLEDGE_SEARCH_TOOL,
                args: { query: "staging database" },
                risk: "read",
              },
            ],
            done: false,
          };
        const result = req.transcript.flatMap((t) => (t.role === "tool" ? t.results : []))[0];
        return { text: `Found: ${result?.output}`, toolCalls: [], done: true };
      },
    };
    const s = session();
    s.directive(M, "ana", { text: "which database does staging run" });
    await new Runner(s, M, bot, model, defaultTools(), { desk: d.access }).drive();
    expect(d.searched).toEqual(["staging database"]);
    const last = s.state(M).turns.at(-1);
    expect(last?.summary).toContain("source: memory db.staging");
  });

  it("asks a named person once, rests, and finishes when the answer comes back as a steer", async () => {
    const d = desk((to) => `Asked ${to}. The answer will come into this session as a steer.`);
    const s = session();
    const runner = new Runner(s, M, bot, new ScriptedModel(), defaultTools(), { desk: d.access });
    s.directive(M, "ana", { text: "Ask Cy: what is the cutover date?" });
    await runner.drive();
    expect(d.asked).toEqual([{ to: "Cy", question: "what is the cutover date?", turn: 1 }]);
    // The turn rests on the question: blocked, not done, and nothing is asked twice.
    const st = s.state(M);
    expect(st.turns).toHaveLength(1);
    expect(st.turns[0]?.reason).toBe("blocked");
    expect(st.turns[0]?.summary).toMatch(/^Waiting for Cy's answer\./);
    // The answer arrives in the answerer's name, in its own scope: the goal stays the goal.
    s.join(M, cy, "contributor");
    s.directive(M, "cy", { text: "Cy answers: the ninth of March", scope: ANSWER_SCOPE });
    await runner.drive();
    const after = s.state(M);
    expect(after.intent.goal?.text).toBe("Ask Cy: what is the cutover date?");
    expect(after.turns.at(-1)?.summary).toBe("DONE Done: Cy answers: the ninth of March");
    expect(d.asked).toHaveLength(1);
  });

  it("finishes at once when memory already held the person's answer, and stops on a refusal", async () => {
    const known = desk(
      () => "Cy already answered this, and team memory kept it: the ninth of March",
    );
    const s = session();
    s.directive(M, "ana", { text: "Ask Cy: what is the cutover date?" });
    await new Runner(s, M, bot, new ScriptedModel(), defaultTools(), {
      desk: known.access,
    }).drive();
    expect(s.state(M).turns.at(-1)?.summary).toContain("DONE Done: Cy already answered this");

    const refused = desk(() => {
      throw new Error("Cy already has 2 questions waiting from here.");
    });
    const t = session();
    t.directive(M, "ana", { text: "Ask Cy: and one more thing?" });
    await new Runner(t, M, bot, new ScriptedModel(), defaultTools(), {
      desk: refused.access,
    }).drive();
    const last = t.state(M).turns.at(-1);
    expect(last?.reason).toBe("blocked");
    expect(last?.summary).toContain("Cy already has 2 questions waiting from here.");
  });
});
