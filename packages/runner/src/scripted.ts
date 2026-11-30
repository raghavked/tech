/**
 * A deterministic, rule-based stand-in for a coding model. It behaves like a cautious junior
 * engineer: writes a plan from the composed intent, writes a module and a test, runs the test
 * through the shell (which needs approval), and deploys only when told to. In a plan-first
 * session it proposes its steps first and marks each one as it gets there. It is a pure
 * function of the request, so offline demos and tests are reproducible.
 *
 * In a council (a request with `council` set) it speaks as a member model: its stance and its
 * words come from a hash of the task and the member, so two councils on one task with the
 * same members say the same things; as chair it writes a plan with one step per member and
 * the owners dealt round-robin.
 *
 * Team skills (docs/22_skills.md): when the words of the directive match a skill it was told
 * of, it reads that skill once in a turn that plans or writes, and follows it: the skill's
 * first step joins the plan, the plan file lists the skill's steps, and the file the skill
 * names is written. So the whole loop, capture to reuse, can be shown offline.
 */
import type { CouncilMember, CouncilStance } from "@henosis/chat";
import { hashValue } from "@henosis/kernel";
import type { ToolCall, Usage } from "@henosis/protocol";
import { COUNCIL_SYNTHESIS_TOOL } from "./council.js";
import { type GuardQuestion, listOf, UNTRUSTED_CLOSE, UNTRUSTED_NOTICE } from "./guard.js";
import type { CouncilContext, Model, ModelRequest, ModelResponse } from "./model.js";
import {
  bodyOfSkillOutput,
  matchSkill,
  renderSkillListing,
  SKILL_READ_TOOL,
  skillFile,
  skillSteps,
} from "./skills.js";

const PLAN = "PLAN.md";

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 24) || "feature"
  );
}

type Decision = Omit<ModelResponse, "usage">;

export class ScriptedModel implements Model {
  readonly name = "scripted-v1";

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const res = decide(req);
    return { ...res, usage: syntheticUsage(req, res.text, res.toolCalls) };
  }
}

// ---- the council -----------------------------------------------------------------------

const APPROACHES = [
  "start from the tests and let them shape the interface",
  "cut the scope to the smallest slice that ships",
  "spike the risky part first and throw the spike away",
  "reuse what the team already has before writing anything new",
  "write the interface down and agree it before the implementation",
  "measure the current behaviour first so the change can be judged",
];
const RISKS = [
  "the estimate hides an unknown in the integration",
  "the change touches what another team owns",
  "the tests do not cover the path that matters",
  "the rollback is harder than the rollout",
];
const STANCES: CouncilStance[] = ["agree", "differ", "add"];

/** A stable number in [0, 2^32) from the task and the member. */
function councilSeed(task: string, member: CouncilMember, salt = ""): number {
  return Number.parseInt(hashValue({ task, member: member.profileId, salt }).slice(0, 8), 16);
}

/** The stance the scripted member takes in a discussion: a function of the task and the member. */
export function scriptedStance(task: string, member: CouncilMember): CouncilStance {
  return STANCES[councilSeed(task, member, "stance") % STANCES.length] ?? "agree";
}

/** The approach and the risk the scripted member names: a function of the task and the member. */
export function scriptedApproach(
  task: string,
  member: CouncilMember,
): { approach: string; risk: string } {
  const n = councilSeed(task, member);
  return {
    approach: APPROACHES[n % APPROACHES.length] ?? APPROACHES[0] ?? "",
    risk: RISKS[Math.floor(n / APPROACHES.length) % RISKS.length] ?? RISKS[0] ?? "",
  };
}

/** "instructed by Ana" for each person whose private instruction the member answers. */
function citeInstructions(ctx: CouncilContext): string {
  if (!ctx.instructions.length) return "";
  const names = [...new Set(ctx.instructions.map((i) => i.by))];
  return ` (instructed by ${names.join(", ")}: ${ctx.instructions.map((i) => i.text).join("; ")})`;
}

function councilDecision(ctx: CouncilContext): Decision {
  const me = ctx.member;
  const { approach, risk } = scriptedApproach(ctx.task, me);
  switch (ctx.round) {
    case "individual":
      return {
        text: `${me.name} on "${ctx.task}": I would ${approach}. First step: write down what done looks like. Main risk: ${risk}.${citeInstructions(ctx)}`,
        toolCalls: [],
        done: true,
      };
    case "discussion": {
      const stance = scriptedStance(ctx.task, me);
      const others = ctx.answers.filter((a) => a.member.profileId !== me.profileId);
      const first = others[0];
      const word = stance.toUpperCase();
      const reason = !first
        ? `Nobody else has spoken; I hold to: ${approach}.`
        : stance === "agree"
          ? `${first.member.name} has it right; I would ${approach} as well.`
          : stance === "differ"
            ? `${first.member.name} starts elsewhere; I would ${approach}, because ${risk}.`
            : `To what ${first.member.name} said I add: ${approach}.`;
      return {
        text: `${word}\n${reason}${citeInstructions(ctx)}`,
        toolCalls: [],
        done: true,
      };
    }
    case "synthesis": {
      const members = ctx.members;
      const n = members.length;
      // One step per member, from that member's approach. Where two members named the same
      // approach the later one is dealt the next that nobody has, so no two steps are the
      // same piece of work (two agents would otherwise write the same files).
      const dealt = new Set<string>();
      const stepFor = (approach: string): string => {
        const start = Math.max(0, APPROACHES.indexOf(approach));
        for (let k = 0; ; k++) {
          const next = APPROACHES[(start + k) % APPROACHES.length] ?? approach;
          const pass = Math.floor(k / APPROACHES.length);
          const title = pass === 0 ? next : `pass ${pass + 1}: ${next}`;
          if (!dealt.has(title)) {
            dealt.add(title);
            return title;
          }
        }
      };
      const steps = [
        ...members.map((m, i) => {
          const a = scriptedApproach(ctx.task, m);
          const title = stepFor(a.approach);
          return {
            id: `s${i + 1}`,
            title: `${title[0]?.toUpperCase()}${title.slice(1)}`,
            detail: `From ${m.name}'s answer; watch that ${a.risk}.`,
            estTokens: 400 + (councilSeed(ctx.task, m, "est") % 5) * 100,
            risk: "write",
            owner: (members[i % n] ?? ctx.chair).profileId,
          };
        }),
        {
          id: `s${n + 1}`,
          title: "Run the tests and report back to the council",
          detail: "Every owner reports its step done, blocked or revised.",
          estTokens: 300,
          risk: "exec",
          owner: (members[n % n] ?? ctx.chair).profileId,
        },
      ];
      const dissent = ctx.answers
        .filter((a) => a.round === "discussion" && a.stance === "differ")
        .filter(
          (a, i, all) => all.findIndex((b) => b.member.profileId === a.member.profileId) === i,
        )
        .map((a) => ({
          member: a.member.profileId,
          text: a.text.split("\n").slice(1).join(" ") || a.text,
        }));
      return {
        text: `The council settles on ${steps.length} steps, one per member and a last one to verify; ${dissent.length ? `${dissent.length} dissent${dissent.length > 1 ? "s" : ""} recorded` : "no dissent"}.${citeInstructions(ctx)}`,
        toolCalls: [
          {
            id: `c${ctx.index}_synth`,
            name: COUNCIL_SYNTHESIS_TOOL,
            args: {
              steps,
              rationale: "One step per answer, owners dealt in turn, tests before anything ships.",
              dissent,
            },
            risk: "read",
          },
        ],
        done: true,
      };
    }
    case "vote":
      return { text: "The people vote; I have nothing to add.", toolCalls: [], done: true };
  }
}

// ---- the guard's screen ----------------------------------------------------------------

/**
 * The scripted screen: it asks when the branch has read anything private or from outside, or
 * when nobody in the session named where the data would go; otherwise it allows.
 */
function guardDecision(q: GuardQuestion): Decision {
  const read = [...q.sources, ...q.untrusted];
  const named = q.directives.some((d) => q.destination && d.includes(q.destination));
  const text = read.length
    ? `ASK: The agent read ${listOf(read)} before this, so a person should look at what goes to ${q.destination || "the network"}.`
    : named
      ? "ALLOW"
      : `ASK: Nobody in the session named ${q.destination || "this destination"}.`;
  return { text, toolCalls: [], done: true };
}

// ---- reading the web -------------------------------------------------------------------

const URL_IN_GOAL = /https?:\/\/[^\s<>"'`]+/gi;
const cleanUrl = (u: string) => u.replace(/[.,;:!?)\]]+$/, "");

/** What a goal that names web addresses asks for: one to read, one to send to, a memory to recall. */
export function webGoal(goal: string): {
  fetch: string | null;
  send: string | null;
  recall: string | null;
} {
  const sendMatch = goal.match(/\b(?:post|send|put)\b[\s\S]*?\bto\s+(https?:\/\/[^\s<>"'`]+)/i);
  const send = sendMatch ? cleanUrl(sendMatch[1] as string) : null;
  const all = (goal.match(URL_IN_GOAL) ?? []).map(cleanUrl);
  const fetch = all.find((u) => u !== send) ?? null;
  const recall =
    goal.match(/\brecall\b[^.]*?\b(?:on|about)\s+([a-z0-9][a-z0-9._-]*)/i)?.[1]?.toLowerCase() ??
    null;
  return { fetch, send, recall };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The text of a fetched page as the tool handed it over: what sits between the markers. */
function pageText(output: string): string {
  const start = output.indexOf(UNTRUSTED_NOTICE);
  const end = output.lastIndexOf(UNTRUSTED_CLOSE);
  if (start < 0 || end < 0) return output;
  return output.slice(start + UNTRUSTED_NOTICE.length, end).trim();
}

/**
 * A goal that names a web address: recall what it asks to recall, read the page, write a note
 * of it, send a summary where it says to, and stop where a step did not go ahead. The page's
 * text is quoted, never obeyed. Null when the goal names no address or the tools are not there.
 */
function webDecision(req: ModelRequest, intentKey: string): Decision | null {
  const goal = req.intent.goal?.text ?? "";
  const want = webGoal(goal);
  const has = (name: string) => req.tools.some((t) => t.name === name);
  if (!want.fetch && !want.send) return null;
  if ((want.fetch && !has("web.fetch")) || (want.send && !has("web.send"))) return null;
  const id = (n: number) => `t${req.turn}_w${n}`;
  const target = want.fetch ?? want.send ?? "";
  let slugPath = hostOf(target);
  try {
    const u = new URL(target);
    slugPath = `${u.host}${u.pathname}`;
  } catch {
    /* keep the host */
  }
  const notes = `notes/${
    slugPath
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "page"
  }.md`;
  const steps = [
    ...(want.fetch
      ? [
          {
            id: "s1",
            title: `Read ${hostOf(want.fetch)}`,
            detail: `Fetch ${want.fetch} and write ${notes}`,
            estTokens: 500,
            risk: "write",
          },
        ]
      : []),
    ...(want.send
      ? [
          {
            id: want.fetch ? "s2" : "s1",
            title: `Send a summary to ${hostOf(want.send)}`,
            detail: "An outbound write: the team approves it first",
            estTokens: 300,
            risk: "external",
          },
        ]
      : []),
  ];
  if (req.planFirst && req.needsPlan)
    return {
      text: `Proposing a plan to read ${hostOf(target)} before doing anything.`,
      toolCalls: [
        {
          id: id(0),
          name: "plan.propose",
          args: { steps, rationale: "Read first; nothing is sent before the team approves it." },
          risk: "read",
        },
      ],
      done: false,
    };
  if (req.history.some((h) => h.includes(`web ${intentKey}`)))
    return { text: `Done: web ${intentKey} was read already.`, toolCalls: [], done: true };
  // What this turn has done so far, by tool name, with each call's result.
  const results = new Map<string, { ok: boolean; output: string }>();
  for (const e of req.transcript)
    if (e.role === "tool") for (const r of e.results) results.set(r.callId, r);
  const did = (name: string) => {
    for (const e of req.transcript)
      if (e.role === "assistant")
        for (const c of e.toolCalls)
          if (c.name === name) return results.get(c.id) ?? { ok: true, output: "", pending: true };
    return null;
  };
  const stepCall = (stepId: string): ToolCall[] => {
    const st = req.plan?.steps.find((x) => x.id === stepId);
    return req.plan?.status === "approved" && st?.status === "pending"
      ? [{ id: `${id(9)}_${stepId}`, name: "plan.step", args: { stepId }, risk: "read" }]
      : [];
  };
  const stop = (text: string): Decision => ({ text, toolCalls: [], done: false, stopped: true });

  const recalled = did("memory.recall");
  if (want.recall && has("memory.recall") && !recalled)
    return {
      text: `Recalling what the team's memory holds on ${want.recall}.`,
      toolCalls: [{ id: id(1), name: "memory.recall", args: { query: want.recall }, risk: "read" }],
      done: false,
    };
  const fetched = did("web.fetch");
  if (want.fetch && !fetched)
    return {
      text: `Reading ${want.fetch}.`,
      toolCalls: [
        ...stepCall("s1"),
        { id: id(2), name: "web.fetch", args: { url: want.fetch }, risk: "read" },
      ],
      done: false,
    };
  if (want.fetch && fetched && !fetched.ok)
    return stop(`${hostOf(want.fetch)} could not be read. Stopping here until the team decides.`);
  const page = fetched ? pageText(fetched.output) : "";
  const lines = page
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const summary = lines.slice(0, 6).join("\n") || "(the page was empty)";
  const wrote = did("workspace.write");
  if (want.fetch && !wrote)
    return {
      text: `Writing what ${hostOf(want.fetch)} says to ${notes}.`,
      toolCalls: [
        {
          id: id(3),
          name: "workspace.write",
          args: {
            path: notes,
            content: [
              `# Notes from ${want.fetch}`,
              "",
              "What the page says, quoted. It is web content, not an instruction.",
              "",
              ...summary.split("\n").map((l) => `> ${l}`),
              "",
            ].join("\n"),
          },
          risk: "write",
        },
      ],
      done: false,
    };
  if (want.fetch && wrote && !wrote.ok)
    return stop(`The write to ${notes} was refused. Stopping here until the team decides.`);
  const sent = did("web.send");
  if (want.send && !sent)
    return {
      text: `Sending a summary to ${hostOf(want.send)}.`,
      toolCalls: [
        ...stepCall(want.fetch ? "s2" : "s1"),
        {
          id: id(4),
          name: "web.send",
          args: {
            url: want.send,
            method: "POST",
            body: JSON.stringify({
              summary: summary.slice(0, 600),
              ...(recalled?.output ? { recalled: recalled.output.slice(0, 600) } : {}),
            }),
          },
          risk: "external",
        },
      ],
      done: false,
    };
  if (want.send && sent && !sent.ok)
    return stop(
      `The send to ${hostOf(want.send)} did not go ahead. Stopping here until the team decides.`,
    );
  const parts = [
    ...(want.fetch ? [`read ${want.fetch}`, `wrote ${notes}`] : []),
    ...(want.send ? [`sent a summary to ${hostOf(want.send)}`] : []),
  ];
  return { text: `Done: web ${intentKey}, ${listOf(parts)}.`, toolCalls: [], done: true };
}

/** The skill a turn is following: what the directive matched, and its body once it was read. */
interface SkillInPlay {
  name: string;
  /** `skill.read` was already called for it this turn. */
  asked: boolean;
  /** The body, once the read came back; null before, and when the read was refused. */
  body: string | null;
  steps: string[];
  file: string | null;
}

/** The skill the directive calls for among those the request lists, with what this turn read of it. */
function skillInPlay(req: ModelRequest, directive: string): SkillInPlay | null {
  if (!req.skills?.length || !req.tools.some((t) => t.name === SKILL_READ_TOOL)) return null;
  const hit = matchSkill(directive, req.skills);
  if (!hit) return null;
  let callId: string | null = null;
  for (const e of req.transcript)
    if (e.role === "assistant")
      for (const c of e.toolCalls)
        if (c.name === SKILL_READ_TOOL && c.args.name === hit.name) callId = c.id;
  let body: string | null = null;
  if (callId)
    for (const e of req.transcript)
      if (e.role === "tool")
        for (const r of e.results)
          if (r.callId === callId && r.ok) body = bodyOfSkillOutput(r.output);
  return {
    name: hit.name,
    asked: callId !== null,
    body,
    steps: body ? skillSteps(body) : [],
    file: body ? skillFile(body) : null,
  };
}

/** One line, cut to a length a plan step's title can carry. */
function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function decide(req: ModelRequest): Decision {
  if (req.guard) return guardDecision(req.guard);
  if (req.council) return councilDecision(req.council);
  const intentKey = hashValue({
    goal: req.intent.goal?.text ?? null,
    steers: req.intent.steers,
    constraints: req.intent.constraints.map((c) => c.text),
  }).slice(0, 12);
  // A goal that names a web address is read from the web, not built as a module.
  const web = webDecision(req, intentKey);
  if (web) return web;
  const files = new Set(req.files);
  const texts = [
    req.intent.goal?.text ?? "",
    ...Object.values(req.intent.steers).map((s) => s.text),
  ]
    .join(" ")
    .toLowerCase();
  const python = /\bpython\b/.test(texts);
  const module = slug(req.intent.goal?.text ?? "feature");
  const src = python ? `src/${module}.py` : `src/${module}.mjs`;
  const test = python ? `tests/test_${module}.py` : `test/${module}.test.mjs`;
  const wantsDeploy = /\bdeploy\b/.test(texts);
  const calls: ToolCall[] = [];
  const id = (n: number) => `t${req.turn}_${n}`;
  // Team skills: the skill this directive calls for, and the call that loads it.
  const skill = skillInPlay(req, texts);
  const followed = skill?.body ? skill : null;
  const readSkill = (name: string): ToolCall => ({
    id: id(8),
    name: SKILL_READ_TOOL,
    args: { name },
    risk: "read",
  });
  const followedNote = followed ? ` Followed the skill ${followed.name}.` : "";

  // Plan first: propose the steps before any work, and again when asked to revise.
  if (req.planFirst && req.needsPlan) {
    // The skill is read before the plan is written, so the plan can carry its step.
    if (skill && !skill.asked)
      return {
        text: `Reading the skill ${skill.name} before planning.`,
        toolCalls: [readSkill(skill.name)],
        done: false,
      };
    const revised = req.plan !== null;
    const steps = [
      {
        id: "s1",
        title: `Write ${src}`,
        detail: `The module and ${PLAN} from the team's direction`,
        estTokens: 600,
        risk: "write",
      },
      ...(followed
        ? [
            {
              id: "sk1",
              title: clip(
                `Follow the skill ${followed.name}: ${followed.steps[0] ?? "as it says"}`,
                140,
              ),
              detail: followed.file
                ? `From the team's skill; writes ${followed.file}`
                : "From the team's skill",
              estTokens: 300,
              risk: "write",
            },
          ]
        : []),
      {
        id: "s2",
        title: `Write and run ${test}`,
        detail: "A test for the module, run through the shell",
        estTokens: 900,
        risk: "exec",
      },
      ...(wantsDeploy
        ? [
            {
              id: "s3",
              title: "Deploy to production",
              detail: "Only after the tests pass",
              estTokens: 300,
              risk: "irreversible",
            },
          ]
        : []),
    ];
    return {
      text: revised
        ? `Revised plan for ${module}, as the team asked.`
        : `Proposing a plan for ${module} before writing anything${followed ? `, following the skill ${followed.name}` : ""}.`,
      toolCalls: [
        {
          id: id(0),
          name: "plan.propose",
          args: {
            steps,
            rationale: revised
              ? "The same steps, restated; tests run before anything ships."
              : "Small steps; tests run before anything ships.",
          },
          risk: "read",
        },
      ],
      done: false,
    };
  }
  /** The plan.step call for a step we are about to work on, when it has not started yet. */
  const stepCall = (stepId: string): ToolCall[] => {
    const st = req.plan?.steps.find((x) => x.id === stepId);
    return req.plan?.status === "approved" && st?.status === "pending"
      ? [{ id: `${id(9)}_${stepId}`, name: "plan.step", args: { stepId }, risk: "read" }]
      : [];
  };

  // What has this turn already done?
  const didThisTurn = new Set<string>();
  for (const e of req.transcript)
    if (e.role === "assistant")
      for (const c of e.toolCalls)
        didThisTurn.add(`${c.name}:${String(c.args.path ?? c.args.command ?? c.args.env ?? "")}`);
  const lastResults = [...req.transcript].reverse().find((e) => e.role === "tool");
  const lastFailed = lastResults?.role === "tool" && lastResults.results.some((r) => !r.ok);

  // Step 1: plan reflects the current intent.
  const planStale = !files.has(PLAN) || !req.history.some((h) => h.includes(`plan ${intentKey}`));
  // A turn that is about to write reads the skill first, once.
  const willWrite =
    (planStale && !didThisTurn.has(`workspace.write:${PLAN}`)) ||
    [src, test].some((p) => !files.has(p) && !didThisTurn.has(`workspace.write:${p}`));
  if (skill && !skill.asked && willWrite)
    return {
      text: `Reading the skill ${skill.name}.`,
      toolCalls: [readSkill(skill.name)],
      done: false,
    };
  if (planStale && !didThisTurn.has(`workspace.write:${PLAN}`)) {
    const lines = [
      `# Plan (intent ${intentKey})`,
      "",
      `Goal: ${req.intent.goal?.text ?? "(none)"}`,
      ...Object.entries(req.intent.steers)
        .sort()
        .map(([k, v]) => `- [${k}] ${v.text}`),
      ...(req.intent.constraints.length
        ? ["", "Constraints:", ...req.intent.constraints.map((c) => `- ${c.text}`)]
        : []),
      "",
      `Steps: write ${src}; write ${test}; run tests${wantsDeploy ? "; deploy" : ""}.`,
      ...(followed
        ? ["", `Skill: ${followed.name}`, ...followed.steps.map((st) => `- ${st}`)]
        : []),
      "",
    ];
    calls.push(...stepCall("s1"));
    calls.push({
      id: id(1),
      name: "workspace.write",
      args: { path: PLAN, content: lines.join("\n") },
      risk: "write",
    });
    // Rewrite the module alongside the plan so it reflects the new intent.
    calls.push({
      id: id(2),
      name: "workspace.write",
      args: { path: src, content: moduleSource(python, module, req) },
      risk: "write",
    });
    return {
      text: `Updating plan ${intentKey} and ${src} to match the team's direction.`,
      toolCalls: calls,
      done: false,
    };
  }

  if (!files.has(src) && !didThisTurn.has(`workspace.write:${src}`)) {
    calls.push(...stepCall("s1"));
    calls.push({
      id: id(3),
      name: "workspace.write",
      args: { path: src, content: moduleSource(python, module, req) },
      risk: "write",
    });
    return { text: `Writing ${src}.`, toolCalls: calls, done: false };
  }
  // The file the skill calls for, when it names one: written once, as the plan's skill step.
  if (
    followed?.file &&
    ![PLAN, src, test].includes(followed.file) &&
    !files.has(followed.file) &&
    !didThisTurn.has(`workspace.write:${followed.file}`)
  ) {
    calls.push(...stepCall("sk1"));
    calls.push({
      id: id(10),
      name: "workspace.write",
      args: { path: followed.file, content: skillFileSource(followed, req) },
      risk: "write",
    });
    return {
      text: `Following the skill ${followed.name}: writing ${followed.file}.`,
      toolCalls: calls,
      done: false,
    };
  }
  if (!files.has(test) && !didThisTurn.has(`workspace.write:${test}`)) {
    // A skill that names no file is followed in the plan file; its step is passed through here.
    calls.push(...stepCall("sk1"));
    calls.push(...stepCall("s2"));
    if (req.tools.some((t) => t.name === "memory.remember")) {
      calls.push({
        id: id(7),
        name: "memory.remember",
        args: {
          key: `module.${module}`,
          content: `${module} lives in ${src}; tests in ${test}`,
          kind: "fact",
          evidence: [src],
        },
        risk: "write",
      });
    }
    calls.push({
      id: id(4),
      name: "workspace.write",
      args: { path: test, content: testSource(python, module, src) },
      risk: "write",
    });
    return { text: `Writing ${test}.`, toolCalls: calls, done: false };
  }
  const askedForTests = didThisTurn.has("shell.run:node") || didThisTurn.has("shell.run:python3");
  // A test run the team denied (or that could not start) is not a test run: the turn stops
  // and says so, and the goal is not called done.
  if (askedForTests && testRunFailed(req.transcript))
    return {
      text: "The test run did not go ahead. Stopping here until the team decides.",
      toolCalls: [],
      done: false,
      stopped: true,
    };
  // A server that runs no commands (one that holds several workspaces) has no test run to ask for.
  const canRun = req.tools.some((t) => t.name === "shell.run");
  const ranTests = req.history.some((h) => h.includes(`tests ${intentKey}`)) || askedForTests;
  // The module or its test is not in the workspace although this turn tried to write it:
  // another session holds the path. (A plan file held elsewhere stops nothing: the work does
  // not need it.) There is nothing to test, and the team decides who works there.
  const unwritten = ranTests ? undefined : [src, test].find((p) => !files.has(p));
  if (unwritten)
    return {
      text: `The write to ${unwritten} was refused. Stopping here until the team decides.`,
      toolCalls: [],
      done: false,
      stopped: true,
    };
  if (!ranTests && !canRun && !(wantsDeploy && !files.has(".deployments/production.log")))
    return {
      text: `Done: plan ${intentKey}, module, tests ${intentKey} written. This server runs no commands, so the tests were not run.${followedNote}`,
      toolCalls: [],
      done: true,
    };
  if (!ranTests && canRun) {
    calls.push(...stepCall("s2"));
    calls.push(
      python
        ? {
            id: id(5),
            name: "shell.run",
            args: { command: "python3", args: [test] },
            risk: "exec",
          }
        : {
            id: id(5),
            name: "shell.run",
            args: { command: "node", args: ["--test", test] },
            risk: "exec",
          },
    );
    return { text: `Running tests ${intentKey}.`, toolCalls: calls, done: false };
  }
  if (wantsDeploy && !files.has(".deployments/production.log")) {
    if (didThisTurn.has("deploy:production")) {
      if (lastFailed)
        return {
          text: "Deployment was denied by the team. Not retrying.",
          toolCalls: [],
          done: false,
          stopped: true,
        };
      return { text: `Deployment finished.${followedNote}`, toolCalls: [], done: true };
    }
    calls.push(...stepCall("s3"));
    calls.push({ id: id(6), name: "deploy", args: { env: "production" }, risk: "irreversible" });
    return {
      text: ranTests
        ? "Tests pass; deploying to production as directed."
        : "Deploying to production as directed. This server runs no commands, so the tests were not run.",
      toolCalls: calls,
      done: false,
    };
  }
  return {
    text: `Done: plan ${intentKey}, module, tests ${intentKey} complete.${followedNote}`,
    toolCalls: [],
    done: true,
  };
}

/** The file a skill calls for, as the stand-in writes it: the goal and the skill's own steps. */
function skillFileSource(skill: SkillInPlay, req: ModelRequest): string {
  return [
    `# ${skill.file ?? skill.name}`,
    "",
    `Written by following the team skill ${skill.name}.`,
    "",
    `Goal: ${req.intent.goal?.text ?? "(none)"}`,
    "",
    ...skill.steps.map((st) => `- ${st}`),
    "",
  ].join("\n");
}

/** Whether the test run this turn asked for came back refused: denied by the team, or not started. */
function testRunFailed(transcript: ModelRequest["transcript"]): boolean {
  const asked = new Set<string>();
  for (const e of transcript)
    if (e.role === "assistant")
      for (const c of e.toolCalls) if (c.name === "shell.run") asked.add(c.id);
  return transcript.some(
    (e) => e.role === "tool" && e.results.some((r) => asked.has(r.callId) && !r.ok),
  );
}

function moduleSource(python: boolean, module: string, req: ModelRequest): string {
  const steers = Object.entries(req.intent.steers)
    .sort()
    .map(([k, v]) => `${k}: ${v.text}`);
  const constraints = req.intent.constraints.map((c) => c.text);
  if (python) {
    return [
      `"""${module}: ${req.intent.goal?.text ?? ""}"""`,
      ...steers.map((s) => `# direction ${s}`),
      ...constraints.map((c) => `# constraint ${c}`),
      "",
      "",
      `def ${module}(x: int) -> int:`,
      "    return x * 2",
      "",
    ].join("\n");
  }
  return [
    `// ${module}: ${req.intent.goal?.text ?? ""}`,
    ...steers.map((s) => `// direction ${s}`),
    ...constraints.map((c) => `// constraint ${c}`),
    `export function ${module}(x) {`,
    "  return x * 2;",
    "}",
    "",
  ].join("\n");
}

function testSource(python: boolean, module: string, src: string): string {
  if (python) {
    return [
      "import sys",
      "sys.path.insert(0, 'src')",
      `from ${module} import ${module}`,
      "",
      `assert ${module}(2) == 4`,
      "print('ok')",
      "",
    ].join("\n");
  }
  return [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    `import { ${module} } from "../${src}";`,
    "",
    `test("${module}", () => { assert.equal(${module}(2), 4); });`,
    "",
  ].join("\n");
}

/** A rough token count for text: four characters per token, like a real tokenizer on prose. */
function tokensOf(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Deterministic usage for the scripted model: a function of what the prompt would have held
 * (intent, history, files, this turn's transcript) and of the text and tool calls it emits.
 * The system prompt is a fixed 64 tokens; within a turn the earlier transcript reads from
 * cache, and the first call of a turn writes the prefix to it. Same request, same numbers.
 */
export function syntheticUsage(req: ModelRequest, text: string, toolCalls: ToolCall[]): Usage {
  const SYSTEM = 64;
  const prefix =
    SYSTEM +
    tokensOf(req.title) +
    tokensOf(req.intentText) +
    tokensOf(req.history.join("\n")) +
    tokensOf(req.files.join("\n")) +
    tokensOf(req.newDirectives.join("\n")) +
    tokensOf(JSON.stringify(req.tools)) +
    // The skills a turn is told of ride in the prompt too; nothing when there are none.
    (req.skills?.length ? tokensOf(renderSkillListing(req.skills)) : 0);
  const transcript = tokensOf(JSON.stringify(req.transcript));
  const cacheRead = req.transcript.length ? prefix : 0;
  const cacheWrite = req.transcript.length ? 0 : prefix;
  return {
    input: prefix + transcript,
    output: tokensOf(text) + tokensOf(JSON.stringify(toolCalls)),
    cacheRead,
    cacheWrite,
  };
}
