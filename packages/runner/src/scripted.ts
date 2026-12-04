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
 * Connectors (docs/24_connectors.md): a goal that names one of the session's connectors
 * ("Look up ticket 42 in Tracker") calls the tool of it the words ask for, once, and says what
 * came back; a connector that is set aside is not used, and the answer says whose it is.
 *
 * Team skills (docs/22_skills.md): when the words of the directive match a skill it was told
 * of, it reads that skill once in a turn that plans or writes, and follows it: the skill's
 * first step joins the plan, the plan file lists the skill's steps, and the file the skill
 * names is written. So the whole loop, capture to reuse, can be shown offline.
 */
import type { CouncilMember, CouncilStance } from "@henosis/chat";
import { hashValue, parsePassageRef } from "@henosis/kernel";
import type { ToolCall, Usage } from "@henosis/protocol";
import { COUNCIL_SYNTHESIS_TOOL } from "./council.js";
import { type GuardQuestion, listOf, UNTRUSTED_CLOSE, UNTRUSTED_NOTICE } from "./guard.js";
import type { CouncilContext, Model, ModelRequest, ModelResponse } from "./model.js";
import { scriptedCodeDecision } from "./scriptedCode.js";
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
  /** It stands in for a provider's sandbox too (scriptedCode.ts): nothing is run anywhere. */
  readonly runsCode = true;

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const res = decide(req);
    const usage = syntheticUsage(req, res.text, res.toolCalls);
    const ran = res.executions?.length ?? 0;
    return { ...res, usage: ran ? { ...usage, codeRuns: ran } : usage };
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
/** The arguments a connector tool needs, from its schema and the words that asked for it. */
function connectorArgs(schema: Record<string, unknown>, said: string): Record<string, unknown> {
  const props = (schema.properties ?? {}) as Record<string, { type?: unknown }>;
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  const number = said.match(/\b\d+\b/)?.[0] ?? null;
  const quoted = said.match(/"([^"]+)"/)?.[1] ?? null;
  const args: Record<string, unknown> = {};
  for (const key of required) {
    const type = props[key]?.type;
    if (type === "integer" || type === "number") args[key] = Number(number ?? 1);
    else if (type === "boolean") args[key] = true;
    else if (/(^|_)(id|key|number|ticket)$/i.test(key) && number) args[key] = number;
    else args[key] = quoted ?? said;
  }
  return args;
}

/**
 * A goal or a steer that names one of the session's connectors: call the tool of it the words
 * ask for, once, and say what came back. A connector set aside for who is present is not
 * used, and nothing read from it earlier is repeated. Null when no connector is named.
 */
function connectorDecision(req: ModelRequest, intentKey: string): Decision | null {
  const listing = req.connectors ?? [];
  if (!listing.length) return null;
  const said = [req.intent.goal?.text ?? "", ...Object.values(req.intent.steers).map((s) => s.text)]
    .filter(Boolean)
    .join(" ");
  const lower = said.toLowerCase();
  // By its name as it is written ("Tracker"), as a word of its own: "write the docs" does not
  // name a connector called Docs.
  const names = (name: string) => {
    const at = said.indexOf(name);
    if (at < 0 || !name.trim()) return false;
    const before = said[at - 1] ?? " ";
    const after = said[at + name.length] ?? " ";
    return !/[A-Za-z0-9]/.test(before) && !/[A-Za-z0-9]/.test(after);
  };
  const named = listing.filter((c) => names(c.name));
  const aside = named.find((c) => c.aside);
  if (aside) {
    const owner = aside.ownerName ?? "Its owner";
    return {
      text: `That came from ${aside.label}, which is not shared with everyone here, so I cannot use it or repeat it now. ${owner} can share it, or I can ask ${aside.ownerName ?? "them"} for you.`,
      toolCalls: [],
      done: true,
    };
  }
  const c = named[0];
  if (!c) return null;
  const writes =
    /\b(create|add|file|open|send|post|update|close|reply|write|delete|comment)\b/.test(lower);
  const tool =
    (writes ? c.tools.find((t) => !t.readOnly) : c.tools.find((t) => t.readOnly)) ?? c.tools[0];
  if (!tool) return { text: `${c.label} lists no tool I can call.`, toolCalls: [], done: true };
  const risk = req.tools.find((t) => t.name === tool.name)?.risk ?? "external";
  const id = (n: number) => `t${req.turn}_c${n}`;
  if (req.planFirst && req.needsPlan)
    return {
      text: `Proposing a plan to use ${c.label} before doing anything.`,
      toolCalls: [
        {
          id: id(0),
          name: "plan.propose",
          args: {
            steps: [
              {
                id: "s1",
                title: `Call ${tool.name}`,
                detail: tool.readOnly
                  ? `Read from ${c.label}`
                  : `Write to ${c.label}: the team approves it first`,
                estTokens: 300,
                risk,
              },
            ],
            rationale: "One call to the team's tool; nothing else is touched.",
          },
          risk: "read",
        },
      ],
      done: false,
    };
  if (req.history.some((h) => h.includes(`connector ${intentKey}`)))
    return { text: `Done: connector ${intentKey} was used already.`, toolCalls: [], done: true };
  const results = new Map<string, { ok: boolean; output: string; withheld?: string | undefined }>();
  for (const e of req.transcript)
    if (e.role === "tool") for (const r of e.results) results.set(r.callId, r);
  let call: ToolCall | null = null;
  for (const e of req.transcript)
    if (e.role === "assistant") for (const k of e.toolCalls) if (k.name === tool.name) call = k;
  if (!call) {
    const step = req.plan?.steps.find((x) => x.id === "s1");
    return {
      text: `${tool.readOnly ? "Reading from" : "Writing to"} ${c.label}.`,
      toolCalls: [
        ...(req.plan?.status === "approved" && step?.status === "pending"
          ? [
              {
                id: `${id(9)}_s1`,
                name: "plan.step",
                args: { stepId: "s1" },
                risk: "read" as const,
              },
            ]
          : []),
        { id: id(1), name: tool.name, args: connectorArgs(tool.schema, said), risk },
      ],
      done: false,
    };
  }
  const result = results.get(call.id);
  if (!result) return { text: `Waiting on ${c.label}.`, toolCalls: [], done: false, stopped: true };
  if (result.withheld)
    return {
      text: `That came from ${c.label}, which is not shared with everyone here, so I cannot repeat it now.`,
      toolCalls: [],
      done: true,
    };
  if (!result.ok)
    return {
      text: `${c.label} did not do it: ${clip(result.output.split("\n")[0] ?? "", 300)}`,
      toolCalls: [],
      done: false,
      stopped: true,
    };
  return {
    text: `Done: connector ${intentKey}. ${c.label} answered: ${clip(pageText(result.output), 600)}`,
    toolCalls: [],
    done: true,
  };
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The scope the desk delivers a person's answer under (the server steers with it). */
export const ANSWER_SCOPE = "answer";

/** A goal of the shape "Ask Bo: which region do we deploy to?": who to ask, and what. */
export function askGoal(goal: string): { to: string; question: string } | null {
  const m = goal.match(
    /^\s*ask\s+@?([\p{L}\p{N}_.'-]+(?:\s[\p{L}\p{N}_.'-]+)?)\s*[:,]\s*(\S.*)$/isu,
  );
  return m ? { to: (m[1] as string).trim(), question: (m[2] as string).trim() } : null;
}

/**
 * A goal that asks a named person something: the question goes out once with `person.ask`,
 * the turn ends, and the person's answer (a steer in the answer scope) completes it. Null when
 * the goal is not of that shape or the session has no desk.
 */
function askDecision(req: ModelRequest): Decision | null {
  const want = askGoal(req.intent.goal?.text ?? "");
  if (!want || !req.tools.some((t) => t.name === "person.ask")) return null;
  const answer = req.intent.steers[ANSWER_SCOPE]?.text;
  if (answer) return { text: `Done: ${answer}`, toolCalls: [], done: true };
  const mark = `question ${hashValue(want).slice(0, 8)}`;
  for (const e of req.transcript)
    if (e.role === "tool")
      for (const r of e.results) {
        if (!r.ok) return { text: r.output, toolCalls: [], done: false, stopped: true };
        // Memory already held the answer: nothing to wait for.
        if (/already answered/.test(r.output))
          return { text: `Done: ${r.output}`, toolCalls: [], done: true };
        // The turn rests here: the answer arrives as a steer and starts the next one.
        return {
          text: `Waiting for ${want.to}'s answer. ${r.output} (${mark})`,
          toolCalls: [],
          done: false,
          stopped: true,
        };
      }
  if (req.history.some((h) => h.includes(mark)))
    return {
      text: `Still waiting for ${want.to}'s answer (${mark}).`,
      toolCalls: [],
      done: false,
      stopped: true,
    };
  return {
    text: `The record may not hold this. Asking ${want.to}.`,
    toolCalls: [{ id: `t${req.turn}_ask`, name: "person.ask", args: { ...want }, risk: "read" }],
    done: false,
  };
}

function decide(req: ModelRequest): Decision {
  if (req.guard) return guardDecision(req.guard);
  if (req.council) return councilDecision(req.council);
  // A goal that asks a named person something goes to that person through the desk.
  const ask = askDecision(req);
  if (ask) return ask;
  // "Run code: ..." is run in the provider's sandbox when the workspace offers it.
  const code = scriptedCodeDecision(req);
  if (code) return code;
  const intentKey = hashValue({
    goal: req.intent.goal?.text ?? null,
    steers: req.intent.steers,
    constraints: req.intent.constraints.map((c) => c.text),
  }).slice(0, 12);
  // A goal that names one of the session's connectors acts in that tool.
  const connector = connectorDecision(req, intentKey);
  if (connector) return connector;
  // A goal that names a web address is read from the web, not built as a module.
  const web = webDecision(req, intentKey);
  if (web) return web;
  // A goal that asks for a document or a small web page is written as one (see `artifactOf`).
  const artifact = artifactOf(req);
  if (artifact) return artifactDecision(req, artifact, intentKey);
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

// ---- documents and pages ---------------------------------------------------------------------

/**
 * What the goal asks to be written when it is not a module: a Markdown document ("Write the
 * onboarding guide") or a small static web page ("Build a landing page"). The stand-in writes
 * it from the goal and the team's directions, rewrites the passage a person quoted
 * (`parsePassageRef`, the Work panel's "Change this") and answers a question about one in
 * words. Like the rest of this file it is a pure function of the request.
 */
export interface ScriptedArtifact {
  kind: "document" | "page";
  /** The file a person opens: the document, or the page's index.html. */
  path: string;
  title: string;
}

const DOCUMENT_GOAL =
  /\b(guide|handbook|memo|proposal|readme|one[- ]pager|write[- ]?up|document|documentation|runbook|faq|doc)\b/i;
const PAGE_GOAL = /\b(landing page|web ?page|website|web ?site|html page|static page)\b/i;

/** "Write the onboarding guide." → "Onboarding guide". */
function artifactTitle(goal: string): string {
  const t = goal
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/^(please\s+)?(write|draft|create|make|prepare|produce|build|start)\s+(up\s+)?/i, "")
    .replace(/^(the|a|an|our|my)\s+/i, "")
    .trim();
  const words = t || "Document";
  return `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`;
}

/** The artifact a goal asks for, or null when the goal is a module to write and test. */
export function scriptedArtifact(
  goal: string,
  files: readonly string[] = [],
): ScriptedArtifact | null {
  // A direction about a passage that landed on the goal itself still means that document.
  const ref = parsePassageRef(goal);
  if (ref && files.includes(ref.path) && /\.(md|markdown)$/i.test(ref.path))
    return { kind: "document", path: ref.path, title: ref.path };
  if (ref) return null;
  if (PAGE_GOAL.test(goal))
    return { kind: "page", path: "site/index.html", title: artifactTitle(goal) };
  if (DOCUMENT_GOAL.test(goal)) {
    const title = artifactTitle(goal);
    return { kind: "document", path: `docs/${slug(title)}.md`, title };
  }
  return null;
}

function artifactOf(req: ModelRequest): ScriptedArtifact | null {
  const goal = req.intent.goal?.text;
  return goal ? scriptedArtifact(goal, req.files) : null;
}

const NOTES_HEADING = "## Notes from the team";

/** The team's directions that are not about a passage, as the document's own list. */
function teamNotes(req: ModelRequest): string[] {
  const steers = Object.entries(req.intent.steers)
    .sort()
    .filter(([, v]) => !parsePassageRef(v.text))
    .map(([k, v]) => `- [${k}] ${v.text}`);
  const constraints = req.intent.constraints.map((c) => `- ${c.text}`);
  const all = [...steers, ...constraints];
  return all.length ? all : ["- None yet."];
}

/** The document as first written: headings, lists, a table, a code block and a link. */
export function scriptedDocument(title: string, req: ModelRequest): string {
  const goal = req.intent.goal?.text ?? title;
  const guide = /\b(guide|handbook|runbook|readme|faq)\b/i.test(title);
  const body = guide
    ? [
        "## First day",
        "",
        "1. Ask for access to the repository, the tracker and the team chat.",
        "2. Read the project brief and the last handoff brief of the session you are joining.",
        "3. Join a live session as an observer and watch one plan go from proposal to approval.",
        "",
        "## First week",
        "",
        "- Pair with the person who drives the session you will work in.",
        "- Rate one plan and say why in a note.",
        "- Take the baton once, with someone beside you.",
        "",
        "## How work moves here",
        "",
        "| Step | Who | What happens |",
        "| --- | --- | --- |",
        "| Plan | The agent | Proposes steps, each with a token estimate |",
        "| Rate | The team | One to five; work starts once the bar is met |",
        "| Gate | The team | A release waits for ratings before it ships |",
        "",
        "## Checklist",
        "",
        "```text",
        "[ ] access granted",
        "[ ] brief read",
        "[ ] first plan rated",
        "```",
      ]
    : [
        "## Summary",
        "",
        `This is a first draft, written from the goal the team set: ${goal}`,
        "",
        "## What is proposed",
        "",
        "1. Agree what done looks like before anything is built.",
        "2. Take the smallest step that can be checked.",
        "3. Decide the rest once that step has been seen working.",
        "",
        "## Options",
        "",
        "| Option | Cost | Risk |",
        "| --- | --- | --- |",
        "| Do the smallest step first | Low | Low |",
        "| Do everything at once | High | High |",
        "",
        "## Open questions",
        "",
        "- Who decides when it is done?",
        "- What would make us stop?",
      ];
  return [
    `# ${title}`,
    "",
    `A draft for the team. Select any passage to ask about it or to have it changed.`,
    "",
    ...body,
    "",
    NOTES_HEADING,
    "",
    ...teamNotes(req),
    "",
    "See also the [team handbook](https://example.com/handbook) for how a change is approved.",
    "",
  ].join("\n");
}

/** A small static page: index.html with a relative stylesheet and script beside it. */
function scriptedPage(title: string, req: ModelRequest): Record<string, string> {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const notes = teamNotes(req)
    .filter((n) => n !== "- None yet.")
    .map((n) => `      <li>${esc(n.replace(/^- /, ""))}</li>`);
  return {
    "site/index.html": [
      "<!doctype html>",
      '<html lang="en">',
      "  <head>",
      '    <meta charset="utf-8" />',
      `    <title>${esc(title)}</title>`,
      '    <link rel="stylesheet" href="style.css" />',
      "  </head>",
      "  <body>",
      "    <main>",
      `      <h1>${esc(title)}</h1>`,
      `      <p class="lede">${esc(req.intent.goal?.text ?? title)}</p>`,
      '      <button id="count" type="button">Pressed 0 times</button>',
      ...(notes.length ? ["      <ul>", ...notes, "      </ul>"] : []),
      "    </main>",
      '    <script src="app.js"></script>',
      "  </body>",
      "</html>",
      "",
    ].join("\n"),
    "site/style.css": [
      "body { margin: 0; font: 16px/1.5 Georgia, serif; background: #f6f0e6; color: #1f2634; }",
      "main { max-width: 34rem; margin: 3rem auto; padding: 0 1.5rem; }",
      "h1 { font-weight: 400; font-size: 2.2rem; margin: 0 0 0.5rem; }",
      ".lede { color: #5b6273; }",
      "button { font: inherit; padding: 0.5rem 1rem; border: 0; border-radius: 999px; background: #56352d; color: #fff8f1; }",
      "",
    ].join("\n"),
    "site/app.js": [
      'const button = document.getElementById("count");',
      "let pressed = 0;",
      'button.addEventListener("click", () => {',
      "  pressed += 1;",
      '  button.textContent = "Pressed " + pressed + (pressed === 1 ? " time" : " times");',
      "});",
      "",
    ].join("\n"),
  };
}

/** What a tool call of this turn returned, by tool name and path; null when it did not succeed. */
function resultOfCall(
  transcript: ModelRequest["transcript"],
  name: string,
  path: string,
): string | null {
  let callId: string | null = null;
  for (const e of transcript)
    if (e.role === "assistant")
      for (const c of e.toolCalls) if (c.name === name && c.args.path === path) callId = c.id;
  if (!callId) return null;
  for (const e of transcript)
    if (e.role === "tool") {
      const r = e.results.find((x) => x.callId === callId);
      if (r) return r.ok ? r.output : null;
    }
  return null;
}

/** The list marker or heading mark a line starts with, kept when the line is rewritten. */
function lead(line: string): string {
  return /^(\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+)/.exec(line)?.[1] ?? "";
}

/**
 * Rewrite the passages the team quoted. A note that says what the passage should say ("Say:
 * …", "Replace with: …") replaces it; any other note is set after it as the stand-in's edit.
 * Returns the new text and how many passages it found.
 */
export function reviseDocument(
  content: string,
  changes: readonly { from: number; to: number; text: string; note: string }[],
): { content: string; changed: number } {
  let lines = content.split("\n");
  let changed = 0;
  for (const c of changes) {
    if (!c.note) continue;
    const passage = c.text.split("\n");
    const same = (at: number) => passage.every((p, i) => (lines[at + i] ?? "").trim() === p.trim());
    // By the lines it names first; a document that moved since is searched for the words.
    let at = same(c.from - 1) ? c.from - 1 : -1;
    if (at < 0)
      for (let i = 0; i + passage.length <= lines.length && at < 0; i++) if (same(i)) at = i;
    if (at < 0) continue;
    const says = /^(?:replace (?:it |this |that )?with|say|write|make it say)\s*[:\s]\s*([\s\S]+)$/i
      .exec(c.note)?.[1]
      ?.trim();
    const first = lines[at] ?? "";
    const last = lines[at + passage.length - 1] ?? "";
    const next = says
      ? says.split("\n").map((l, i) => (i === 0 ? `${lead(first)}${l}` : l))
      : [...lines.slice(at, at + passage.length - 1), `${last} ${c.note.replace(/\s+/g, " ")}`];
    lines = [...lines.slice(0, at), ...next, ...lines.slice(at + passage.length)];
    changed += 1;
  }
  return { content: lines.join("\n"), changed };
}

/** Replace the body of the notes section with the team's directions as they stand now. */
function withNotes(content: string, notes: string[]): string {
  const lines = content.split("\n");
  const at = lines.indexOf(NOTES_HEADING);
  if (at < 0) return content;
  let end = at + 1;
  while (
    end < lines.length &&
    !/^#{1,6}\s/.test(lines[end] ?? "") &&
    !/^See also /.test(lines[end] ?? "")
  )
    end++;
  return [...lines.slice(0, at + 1), "", ...notes, "", ...lines.slice(end)].join("\n");
}

/** The heading a line sits under, for an answer that says where a passage is. */
function headingAbove(content: string, line: number): string | null {
  const lines = content.split("\n");
  for (let i = Math.min(line - 1, lines.length - 1); i >= 0; i--) {
    const m = /^#{1,6}\s+(.+)$/.exec(lines[i] ?? "");
    if (m) return m[1] ?? null;
  }
  return null;
}

function artifactDecision(req: ModelRequest, a: ScriptedArtifact, intentKey: string): Decision {
  const id = (n: number) => `t${req.turn}_${n}`;
  const files = new Set(req.files);
  const did = new Set<string>();
  for (const e of req.transcript)
    if (e.role === "assistant")
      for (const c of e.toolCalls) did.add(`${c.name}:${String(c.args.path ?? "")}`);
  const noun = a.kind === "page" ? "page" : "document";
  const mark = `${noun} ${intentKey}`;
  const stepCall = (stepId: string): ToolCall[] => {
    const st = req.plan?.steps.find((x) => x.id === stepId);
    return req.plan?.status === "approved" && st?.status === "pending"
      ? [{ id: `${id(9)}_${stepId}`, name: "plan.step", args: { stepId }, risk: "read" }]
      : [];
  };
  const write = (n: number, path: string, content: string): ToolCall => ({
    id: id(n),
    name: "workspace.write",
    args: { path, content },
    risk: "write",
  });
  const readCall = (n: number): ToolCall => ({
    id: id(n),
    name: "workspace.read",
    args: { path: a.path },
    risk: "read",
  });

  // Plan first: the same two small steps for a document as for a module.
  if (req.planFirst && req.needsPlan) {
    const revised = req.plan !== null;
    return {
      text: revised
        ? `Revised plan for the ${noun}, as the team asked.`
        : `Proposing a plan for the ${noun} before writing anything.`,
      toolCalls: [
        {
          id: id(0),
          name: "plan.propose",
          args: {
            steps: [
              {
                id: "s1",
                title: `Write ${a.path}`,
                detail: `The ${noun}, from the team's direction`,
                estTokens: 700,
                risk: "write",
              },
              {
                id: "s2",
                title: "Read it back",
                detail: "Read what was written before calling it done",
                estTokens: 200,
                risk: "read",
              },
            ],
            rationale: "Write it, then read it back; the team can change any passage after.",
          },
          risk: "read",
        },
      ],
      done: false,
    };
  }

  const refs = [req.intent.goal?.text ?? "", ...Object.values(req.intent.steers).map((s) => s.text)]
    .map(parsePassageRef)
    .filter((r): r is NonNullable<typeof r> => r !== null && r.path === a.path);
  const asks = refs.filter((r) => r.intent === "ask");
  const changes = refs.filter((r) => r.intent === "change");
  const where = (r: { from: number; to: number }) =>
    r.from === r.to ? `line ${r.from}` : `lines ${r.from} to ${r.to}`;
  const read = resultOfCall(req.transcript, "workspace.read", a.path);
  const finish = (said = ""): Decision => {
    const answers = asks.map((r) => {
      const under = read ? headingAbove(read, r.from) : null;
      return `About ${where(r)} of ${a.path}: that passage${under ? ` is under "${under}" and` : ""} was written from the goal "${req.intent.goal?.text ?? ""}". Quote it with Change this and say what it should say, and I will rewrite it.`;
    });
    return {
      text: [`Done: ${mark} is in ${a.path}.`, said, ...answers].filter(Boolean).join(" "),
      toolCalls: [],
      done: true,
    };
  };

  const wrote = did.has(`workspace.write:${a.path}`);
  if (!files.has(a.path)) {
    // Asked to write it this turn and it is not there: another session holds the path.
    if (wrote)
      return {
        text: `The write to ${a.path} was refused. Stopping here until the team decides.`,
        toolCalls: [],
        done: false,
        stopped: true,
      };
    const made =
      a.kind === "page"
        ? Object.entries(scriptedPage(a.title, req)).map(([path, content], i) =>
            write(i + 1, path, content),
          )
        : [write(1, a.path, scriptedDocument(a.title, req))];
    return { text: `Writing ${a.path}.`, toolCalls: [...stepCall("s1"), ...made], done: false };
  }
  if (wrote) {
    // Plan first: the second step reads back what the first wrote.
    const back = stepCall("s2");
    if (back.length && !did.has(`workspace.read:${a.path}`))
      return { text: `Reading ${a.path} back.`, toolCalls: [...back, readCall(5)], done: false };
    return finish();
  }
  // It is written and nothing the team said since changes it.
  if (req.history.some((h) => h.includes(mark))) return finish();
  if (a.kind === "page") {
    const page = scriptedPage(a.title, req);
    return {
      text: `Updating ${a.path} to match the team's direction.`,
      toolCalls: [write(1, a.path, page[a.path] ?? "")],
      done: false,
    };
  }
  // A document that exists is read before it is changed: a person may have edited it.
  if (read === null) {
    if (did.has(`workspace.read:${a.path}`)) return finish("I could not read it back.");
    return {
      text:
        asks.length && !changes.length
          ? `Reading ${a.path}.`
          : `Reading ${a.path} before changing it.`,
      toolCalls: [readCall(4)],
      done: false,
    };
  }
  const revised = reviseDocument(read, changes);
  const next = withNotes(revised.content, teamNotes(req));
  if (next === read)
    return finish(
      changes.some((c) => !c.note)
        ? "Say what the quoted passage should say and I will rewrite it."
        : changes.length
          ? "I could not find the quoted passage in it; it may have changed since."
          : "",
    );
  return {
    text: revised.changed
      ? `Rewriting ${changes.map(where).join(" and ")} of ${a.path} as asked.`
      : `Updating the team's notes in ${a.path}.`,
    toolCalls: [write(2, a.path, next)],
    done: false,
  };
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
