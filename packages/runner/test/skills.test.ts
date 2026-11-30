/**
 * Team skills in the runner (docs/22_skills.md): what a turn is told of, the tool that loads a
 * body, and the scripted model following a skill whose words match the directive.
 */
import { activePlan, Session } from "@henosis/kernel";
import {
  type Actor,
  DEFAULT_APPROVAL_POLICY,
  DEFAULT_SESSION_POLICY,
  MAIN_BRANCH,
  type SessionPolicy,
} from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import type { Model, ModelRequest, ModelResponse } from "../src/model.js";
import { Runner } from "../src/runner.js";
import { ScriptedModel } from "../src/scripted.js";
import {
  MAX_LISTED_SKILLS,
  MAX_LISTING_CHARS,
  matchSkill,
  renderSkillBody,
  renderSkillListing,
  SKILL_READ_TOOL,
  type SkillListing,
  skillFile,
  skillOverlap,
  skillSteps,
  skillWords,
} from "../src/skills.js";
import { defaultTools, type SkillAccess } from "../src/tools.js";

const M = MAIN_BRANCH;
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bot: Actor = { id: "agent", kind: "agent", name: "Agent" };
// No shell approvals in the way: the tests here are about the skill, not the gates.
const policy: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: { ...DEFAULT_APPROVAL_POLICY, exec: "none" },
  maxTurns: 20,
};

const LIMITER = {
  name: "rate-limiter-api",
  description: "Use this for a task like “Rate limiter for the API”.",
  body: [
    "# Rate limiter api",
    "",
    "## Do this",
    "1. Also write `docs/limits.md` with the limits and how to change them",
    "2. Keep the window in one constant",
    "",
  ].join("\n"),
};

/** A library of one session: what it lists, and every read it was asked for. */
function library(skills: (SkillListing & { body: string })[]) {
  const reads: { name: string; turn: number; agentId: string; branch: string }[] = [];
  const access: SkillAccess = {
    list: () => skills.map(({ name, description }) => ({ name, description })),
    read: (name, at) => {
      const s = skills.find((x) => x.name === name);
      if (!s) throw new Error(`no skill named ${name} is in use here`);
      reads.push({ name, ...at });
      return renderSkillBody(s);
    },
  };
  return { access, reads };
}

function session(p: SessionPolicy = policy) {
  const s = Session.create("s", "Demo", p);
  s.join(M, ana, "owner");
  return s;
}

describe("the words a directive and a skill share", () => {
  it("keeps the words that say what a task is about, plurals folded", () => {
    expect(skillWords("Build the rate limiters for our API")).toEqual(["rate", "limiter", "api"]);
    expect(skillWords("a an of")).toEqual([]);
  });

  it("matches a directive to the skill that shares two words and half of the smaller set", () => {
    const skills = [
      LIMITER,
      { name: "changelog-entry", description: "Use when a release needs a changelog entry." },
    ];
    expect(matchSkill("Upload rate limiter with a burst allowance", skills)?.name).toBe(
      "rate-limiter-api",
    );
    expect(matchSkill("Write the changelog entry for the release", skills)?.name).toBe(
      "changelog-entry",
    );
    // One shared word is not a match, and neither is a directive about something else.
    expect(matchSkill("Rate the candidates", skills)).toBeNull();
    expect(matchSkill("Fix the login page", skills)).toBeNull();
    expect(skillOverlap("rate limiter", "rate limiter for uploads").share).toBe(1);
  });

  it("is deterministic when two skills match equally: the name decides", () => {
    const twins = [
      { name: "b-limiter", description: "rate limiter" },
      { name: "a-limiter", description: "rate limiter" },
    ];
    expect(matchSkill("a rate limiter", twins)?.name).toBe("a-limiter");
  });

  it("reads a body's steps and the first file it names", () => {
    expect(skillSteps(LIMITER.body)).toEqual([
      "Also write `docs/limits.md` with the limits and how to change them",
      "Keep the window in one constant",
    ]);
    expect(skillFile(LIMITER.body)).toBe("docs/limits.md");
    expect(skillFile("Run `npm test` and read `../secrets.env`")).toBeNull();
    expect(skillSteps("```\n- not a step\n```\n- a step")).toEqual(["a step"]);
  });
});

describe("what a turn is told of the skills", () => {
  it("lists names and descriptions compactly, and never past its caps", () => {
    const one = renderSkillListing([LIMITER]);
    expect(one).toContain("TEAM SKILLS");
    expect(one).toContain("- rate-limiter-api: Use this for a task like");
    expect(one).not.toContain("docs/limits.md");
    expect(renderSkillListing([])).toBe("");
    const many = Array.from({ length: 80 }, (_, i) => ({
      name: `skill-${i}`,
      description: "x".repeat(900),
    }));
    const text = renderSkillListing(many);
    expect(text.split("\n").filter((l) => l.startsWith("- ")).length).toBeLessThanOrEqual(
      MAX_LISTED_SKILLS,
    );
    expect(text.length).toBeLessThan(MAX_LISTING_CHARS + 200);
    expect(text).toMatch(/\d+ more are not listed here/);
  });

  it("tells the model the skills in scope and offers skill.read only while there is one", async () => {
    const seen: ModelRequest[] = [];
    const probe: Model = {
      name: "probe",
      async complete(req): Promise<ModelResponse> {
        seen.push(req);
        return { text: "ok", toolCalls: [], done: true };
      },
    };
    const none = session();
    none.directive(M, "ana", { text: "Rate limiter for the API" });
    await new Runner(none, M, bot, probe, defaultTools()).drive();
    expect(seen[0]?.skills).toBeUndefined();
    expect(seen[0]?.tools.map((t) => t.name)).not.toContain(SKILL_READ_TOOL);

    const some = session();
    some.directive(M, "ana", { text: "Rate limiter for the API" });
    const { access } = library([LIMITER]);
    await new Runner(some, M, bot, probe, defaultTools(), { skills: access }).drive();
    const req = seen[seen.length - 1];
    expect(req?.skills).toEqual([{ name: LIMITER.name, description: LIMITER.description }]);
    expect(req?.tools.map((t) => t.name)).toContain(SKILL_READ_TOOL);
    // Only the name and the description are told; the body waits for the tool.
    expect(JSON.stringify(req)).not.toContain("docs/limits.md");
  });
});

describe("the scripted model follows a matching skill", () => {
  it("reads the skill once, writes the file it calls for and says so", async () => {
    const s = session();
    const { access, reads } = library([LIMITER]);
    s.directive(M, "ana", { text: "Upload rate limiter" });
    await new Runner(s, M, bot, new ScriptedModel(), defaultTools(), { skills: access }).drive();
    const st = s.state();
    expect(reads).toEqual([{ name: "rate-limiter-api", turn: 1, agentId: "agent", branch: M }]);
    expect(Object.keys(st.workspace)).toContain("docs/limits.md");
    expect(s.readFile(M, "docs/limits.md")).toContain("following the team skill rate-limiter-api");
    expect(s.readFile(M, "PLAN.md")).toContain("Skill: rate-limiter-api");
    expect(st.turns.at(-1)?.summary).toContain("Followed the skill rate-limiter-api.");
    // The read is in the log as a tool call of risk read: the stream shows it.
    const calls = s
      .events(M)
      .flatMap((e) => (e.kind === "agent.tool.requested" ? [e.payload.call] : []));
    expect(calls.filter((c) => c.name === SKILL_READ_TOOL)).toEqual([
      expect.objectContaining({ args: { name: "rate-limiter-api" }, risk: "read" }),
    ]);
  });

  it("does none of it without the skill, or for a directive the skill does not match", async () => {
    const plain = session();
    plain.directive(M, "ana", { text: "Upload rate limiter" });
    await new Runner(plain, M, bot, new ScriptedModel(), defaultTools()).drive();
    expect(Object.keys(plain.state().workspace)).not.toContain("docs/limits.md");
    expect(plain.state().turns.at(-1)?.summary).not.toContain("Followed the skill");

    const other = session();
    const { access, reads } = library([LIMITER]);
    other.directive(M, "ana", { text: "Fix the login page" });
    await new Runner(other, M, bot, new ScriptedModel(), defaultTools(), {
      skills: access,
    }).drive();
    expect(reads).toEqual([]);
    expect(Object.keys(other.state().workspace)).not.toContain("docs/limits.md");
  });

  it("plan first: reads the skill before planning, and the plan carries the skill's step", async () => {
    const s = session({ ...policy, planFirst: true, planApproval: { min: 1, average: 3 } });
    const { access, reads } = library([LIMITER]);
    s.directive(M, "ana", { text: "Upload rate limiter" });
    const r = new Runner(s, M, bot, new ScriptedModel(), defaultTools(), { skills: access });
    await r.drive();
    const plan = activePlan(s.state());
    expect(plan?.status).toBe("proposed");
    expect(reads.length).toBe(1);
    expect(plan?.steps.map((st) => st.id)).toEqual(["s1", "sk1", "s2"]);
    expect(plan?.steps[1]?.title).toContain("Follow the skill rate-limiter-api: Also write");
    // The read is a read: it ran before the plan was approved.
    expect(Object.keys(s.state().workspace)).toEqual([]);

    s.ratePlan(M, "ana", plan?.id ?? "", 5);
    await r.drive();
    const done = activePlan(s.state());
    expect(Object.keys(s.state().workspace)).toContain("docs/limits.md");
    expect(done?.steps.every((st) => st.status === "done")).toBe(true);
    expect(s.state().turns.at(-1)?.summary).toMatch(/^DONE /);
  });

  it("goes on without a skill whose read is refused", async () => {
    const s = session();
    const access: SkillAccess = {
      list: () => [{ name: LIMITER.name, description: LIMITER.description }],
      read: () => {
        throw new Error("no skill named rate-limiter-api is in use here");
      },
    };
    s.directive(M, "ana", { text: "Upload rate limiter" });
    await new Runner(s, M, bot, new ScriptedModel(), defaultTools(), { skills: access }).drive();
    expect(s.state().turns.at(-1)?.summary).toMatch(/^DONE /);
    expect(s.state().turns.at(-1)?.summary).not.toContain("Followed the skill");
  });
});
