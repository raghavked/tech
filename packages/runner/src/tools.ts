/**
 * Tools execute against the session so every workspace change is a logged event. The shell
 * runs in a materialized scratch copy of the workspace; its output is recorded, its side
 * effects on disk are not (the log stays authoritative).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { activePlan, type PlanStepInput, type Session } from "@henosis/kernel";
import type { ConnectedDocument, ConnectorRef, ReturnedItems, ToolCall } from "@henosis/protocol";
import { browserRead, playwrightModule } from "./browser.js";
import { type DeskAccess, knowledgeSearch, personAsk } from "./desk.js";
import type { Net } from "./egress.js";
import { type Outbound, shellOutbound } from "./guard.js";
import type { ToolSpec } from "./model.js";
import { SKILL_READ_TOOL, type SkillListing } from "./skills.js";
import { webFetch, webSend } from "./web.js";

/**
 * The fleet layer's hook into a session's tools. When present, writes to paths another
 * session in the project holds are refused and become failed tool results the model sees.
 */
export interface WorkspaceGuard {
  checkWrite(
    path: string,
  ): { ok: true } | { ok: false; holderSessionId: string; holderOwner: string; claimId: string };
  claim(
    resource:
      | { type: "path"; pattern: string }
      | { type: "service"; name: string }
      | { type: "ticket"; key: string },
    mode: "exclusive" | "shared",
    reason: string,
  ): { granted: boolean; claimId: string; detail: string };
  release(claimId: string): string;
  /** Text appended to the model's context describing the rest of the fleet. */
  context(): string;
  /** Called by the runner at the end of every turn. */
  reportStatus(): void;
  /**
   * Whether a claim is still held. The runner asks it of the claims that refused its writes:
   * a turn that ended blocked on a file starts again once that file is let go.
   */
  holds?(claimId: string): boolean;
}

/** The organisation memory's hook into a session: attributed writes, scoped reads. */
export interface MemoryAccess {
  remember(input: {
    key?: string;
    content: string;
    kind?: "fact" | "decision" | "convention";
    tags?: string[];
    evidence?: string[];
    path?: string;
  }): string;
  /**
   * What the memory holds on a query. A plain string, or with `private` the people whose
   * private entries the answer holds ("Ana's private memory"), which the guard then tracks.
   */
  recall(query: string): string | ToolOutput;
  /** Rendered team memory for this session's scope chain; injected into the model context. */
  context(): string;
}

/**
 * What a tool hands back when its result is more than text (guard.ts). `private` names the
 * personal sources the output holds, as a person would name them; `untrusted` names where
 * text from outside the team came from.
 */
export interface ToolOutput {
  output: string;
  private?: string[] | undefined;
  untrusted?: string[] | undefined;
  /** The connector the output came from (docs/24_connectors.md); recorded on the result. */
  connector?: ConnectorRef | undefined;
  /** A connector's call: what came back by name and count, never content (connected.ts). */
  returned?: ReturnedItems | undefined;
  /** A connector's call: the documents the answer carried, already kept in the session's blobs. */
  documents?: ConnectedDocument[] | undefined;
}

/**
 * The team's skills as one session's agent reaches them (docs/22_skills.md): the names and
 * descriptions of the active skills in its scope, and the body of one, whose reading is
 * recorded as a use.
 */
export interface SkillAccess {
  list(): SkillListing[];
  /** The skill's body as the model reads it; throws when no active skill in scope has that name. */
  read(name: string, at: { branch: string; turn: number; agentId: string }): string;
}

export interface ToolContext {
  session: Session;
  branch: string;
  agentId: string;
  guard?: WorkspaceGuard | undefined;
  memory?: MemoryAccess | undefined;
  /**
   * The workspace firewall (egress.ts): the only way a tool reaches anything outside the
   * session. Absent when the session has none, and then nothing outside is reachable.
   */
  net?: Net | undefined;
  skills?: SkillAccess | undefined;
  /** The desk (desk.ts): the team's record to look an answer up in, and a named person to ask. */
  desk?: DeskAccess | undefined;
}

export interface ToolImpl {
  spec: ToolSpec;
  /**
   * True when the tool starts a process on the machine the server runs on. Such a tool is for
   * a server a person runs for themselves; a server that holds several workspaces drops it
   * (`withoutHostTools`), since the process would run beside every workspace's data.
   */
  host?: boolean;
  /**
   * What a call says of itself when it leaves the session: where to, and whether it sends data
   * out (`write`) or only asks (`read`). The guard (guard.ts) holds an outbound write for a
   * person once the branch has read private or untrusted data. Null for a call that stays in.
   */
  outbound?(args: Record<string, unknown>): Outbound | null;
  /**
   * Why the tool cannot be called right now, or null (a connector set aside while someone it
   * is not shared with is present). An unavailable tool is not offered to the model, and a
   * call to it fails with the sentence before anyone is asked to approve it.
   */
  unavailable?(): string | null;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string | ToolOutput>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolImpl>();
  register(tool: ToolImpl): this {
    this.tools.set(tool.spec.name, tool);
    return this;
  }
  /** The same tools less every one that runs a process on the host. */
  withoutHostTools(): ToolRegistry {
    const out = new ToolRegistry();
    for (const t of this.tools.values()) if (!t.host) out.register(t);
    return out;
  }
  get(name: string): ToolImpl | undefined {
    return this.tools.get(name);
  }
  specs(): ToolSpec[] {
    return this.all()
      .filter((t) => !t.unavailable?.())
      .map((t) => t.spec);
  }
  /** Every tool, offered or not. */
  protected all(): ToolImpl[] {
    return [...this.tools.values()];
  }
  /** Build a ToolCall with the registry's risk class for the tool. */
  call(id: string, name: string, args: Record<string, unknown>): ToolCall {
    const t = this.get(name);
    return { id, name, args, risk: t?.spec.risk ?? "irreversible" };
  }
  /**
   * The same tools and, after them, the ones `more` answers at the moment it is asked: one
   * session's connector tools, which change with who is present. A name the registry already
   * has stays the registry's.
   */
  withDynamic(more: () => ToolImpl[]): ToolRegistry {
    return new LayeredRegistry(this, more);
  }
}

class LayeredRegistry extends ToolRegistry {
  constructor(
    private readonly base: ToolRegistry,
    private readonly more: () => ToolImpl[],
  ) {
    super();
  }
  override register(tool: ToolImpl): this {
    this.base.register(tool);
    return this;
  }
  override withoutHostTools(): ToolRegistry {
    return new LayeredRegistry(this.base.withoutHostTools(), this.more);
  }
  override get(name: string): ToolImpl | undefined {
    return this.base.get(name) ?? this.more().find((t) => t.spec.name === name);
  }
  protected override all(): ToolImpl[] {
    const own = (this.base as LayeredRegistry).all();
    const names = new Set(own.map((t) => t.spec.name));
    return [...own, ...this.more().filter((t) => !names.has(t.spec.name))];
  }
}

function safePath(p: unknown): string {
  if (typeof p !== "string" || !p) throw new Error("path must be a non-empty string");
  const n = normalize(p).replace(/\\/g, "/");
  if (n.startsWith("/") || n.startsWith("..") || n.includes("/../"))
    throw new Error(`unsafe path ${p}`);
  return n;
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new Error(`${name} must be a string`);
  return v;
};

export const workspaceList: ToolImpl = {
  spec: {
    name: "workspace.list",
    description: "List files in the workspace.",
    risk: "read",
    schema: { type: "object", properties: {}, additionalProperties: false },
  },
  async run(_args, ctx) {
    return Object.keys(ctx.session.state(ctx.branch).workspace).sort().join("\n") || "(empty)";
  },
};

export const workspaceRead: ToolImpl = {
  spec: {
    name: "workspace.read",
    description: "Read a file from the workspace.",
    risk: "read",
    schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    const path = safePath(args.path);
    const content = ctx.session.readFile(ctx.branch, path);
    if (content === undefined) throw new Error(`no such file ${path}`);
    return content;
  },
};

export const workspaceWrite: ToolImpl = {
  spec: {
    name: "workspace.write",
    description: "Create or overwrite a file in the workspace.",
    risk: "write",
    schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    const path = safePath(args.path);
    guardWrite(ctx, path);
    ctx.session.writeFile(ctx.branch, ctx.agentId, path, str(args.content, "content"));
    return `wrote ${path}`;
  },
};

export const workspaceDelete: ToolImpl = {
  spec: {
    name: "workspace.delete",
    description: "Delete a file from the workspace.",
    risk: "write",
    schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    const path = safePath(args.path);
    guardWrite(ctx, path);
    ctx.session.deleteFile(ctx.branch, ctx.agentId, path);
    return `deleted ${path}`;
  },
};

function guardWrite(ctx: ToolContext, path: string): void {
  if (!ctx.guard) return;
  const verdict = ctx.guard.checkWrite(path);
  if (verdict.ok) return;
  ctx.session.recordBlockedWrite(
    ctx.branch,
    ctx.agentId,
    path,
    verdict.holderSessionId,
    verdict.claimId,
  );
  throw new Error(
    `${path} is held by ${verdict.holderOwner}'s session (claim ${verdict.claimId}); claim it with fleet.claim or work elsewhere`,
  );
}

export const fleetClaim: ToolImpl = {
  spec: {
    name: "fleet.claim",
    description:
      "Claim a path prefix, service or ticket for this session so other agents in the project do not touch it. Denied if another session holds it; the lead then arbitrates.",
    risk: "write",
    schema: {
      type: "object",
      properties: {
        resource: {
          type: "string",
          description: "path prefix like src/billing/, or service:<name>, or ticket:<key>",
        },
        mode: { type: "string", enum: ["exclusive", "shared"] },
        reason: { type: "string" },
      },
      required: ["resource"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    if (!ctx.guard) return "no fleet in this session; nothing to claim";
    const raw = str(args.resource, "resource");
    const resource = raw.startsWith("service:")
      ? ({ type: "service", name: raw.slice(8) } as const)
      : raw.startsWith("ticket:")
        ? ({ type: "ticket", key: raw.slice(7) } as const)
        : ({ type: "path", pattern: safePath(raw) } as const);
    const mode = args.mode === "shared" ? "shared" : "exclusive";
    const v = ctx.guard.claim(resource, mode, typeof args.reason === "string" ? args.reason : "");
    if (!v.granted) throw new Error(`claim denied: ${v.detail}`);
    return `claim ${v.claimId} granted: ${v.detail}`;
  },
};

export const fleetRelease: ToolImpl = {
  spec: {
    name: "fleet.release",
    description: "Release a claim this session holds.",
    risk: "write",
    schema: {
      type: "object",
      properties: { claimId: { type: "string" } },
      required: ["claimId"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    if (!ctx.guard) return "no fleet in this session";
    return ctx.guard.release(str(args.claimId, "claimId"));
  },
};

export const fleetStatus: ToolImpl = {
  spec: {
    name: "fleet.status",
    description: "What the other agents in this project are doing and what they hold.",
    risk: "read",
    schema: { type: "object", properties: {}, additionalProperties: false },
  },
  async run(_args, ctx) {
    return ctx.guard?.context() || "no other agents in this project";
  },
};

export const memoryRemember: ToolImpl = {
  spec: {
    name: "memory.remember",
    description:
      "Record a fact, decision or convention in the team's shared memory, attributed to this session's engineer. Use a short key like db.engine so later updates supersede it.",
    risk: "write",
    schema: {
      type: "object",
      properties: {
        key: { type: "string" },
        content: { type: "string" },
        kind: { type: "string", enum: ["fact", "decision", "convention"] },
        tags: { type: "array", items: { type: "string" } },
        evidence: { type: "array", items: { type: "string" } },
        path: { type: "string", description: "optional path prefix the entry is about" },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    if (!ctx.memory) return "no shared memory in this session";
    const kind = args.kind === "decision" || args.kind === "convention" ? args.kind : "fact";
    return ctx.memory.remember({
      content: str(args.content, "content"),
      kind,
      ...(typeof args.key === "string" ? { key: args.key } : {}),
      ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
      ...(Array.isArray(args.evidence) ? { evidence: args.evidence.map(String) } : {}),
      ...(typeof args.path === "string" ? { path: safePath(args.path) } : {}),
    });
  },
};

export const memoryRecall: ToolImpl = {
  spec: {
    name: "memory.recall",
    description: "Search the team's shared memory for this project, team and organisation.",
    risk: "read",
    schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    if (!ctx.memory) return "no shared memory in this session";
    return ctx.memory.recall(str(args.query, "query"));
  },
};

/** Team skills: the body of one is loaded only when it applies; the reading is recorded as a use. */
export const skillRead: ToolImpl = {
  spec: {
    name: SKILL_READ_TOOL,
    description:
      "Load one of the team's saved skills by name: a recipe for a kind of task, kept from work that went well. The names and when each applies are listed under TEAM SKILLS. Read the one that applies before you plan or act, and follow it.",
    risk: "read",
    schema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    if (!ctx.skills) return "no team skills in this session";
    return ctx.skills.read(str(args.name, "name"), {
      branch: ctx.branch,
      turn: ctx.session.state(ctx.branch).turn,
      agentId: ctx.agentId,
    });
  },
};

const SHELL_ALLOWLIST = new Set([
  "node",
  "ls",
  "cat",
  "echo",
  "wc",
  "grep",
  "head",
  "tail",
  "sort",
  "python3",
]);

/** The variables a command needs to start at all; nothing else of the server's environment is passed. */
const SHELL_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TZ", "SystemRoot"] as const;

/** The environment a command runs in: the few variables above, with the scratch copy as its home. */
export function shellEnv(
  dir: string,
  from: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = { HOME: dir, TMPDIR: dir };
  for (const k of SHELL_ENV_KEYS) {
    const v = from[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/**
 * An argument that names a place outside the scratch copy: an absolute path, a parent path, a
 * home path, or one of those behind a flag (`--file=/etc/passwd`, `-f/etc/passwd`).
 */
export function escapesWorkspace(arg: string): boolean {
  const value = arg.startsWith("-") ? arg.replace(/^-+[^=/~.]*=?/, "") : arg;
  if (!value) return false;
  if (value.startsWith("/") || value.startsWith("~") || /^[A-Za-z]:[\\/]/.test(value)) return true;
  return value.split(/[\\/]/).includes("..");
}

export const shellRun: ToolImpl = {
  host: true,
  // A command that names a URL or a program that opens a connection is an outbound write.
  outbound: (args) =>
    shellOutbound(
      typeof args.command === "string" ? args.command : "",
      Array.isArray(args.args) ? args.args.map(String) : [],
    ),
  spec: {
    name: "shell.run",
    description:
      "Run an allow-listed command in a scratch copy of the workspace and return its output. Changes it makes on disk are discarded.",
    risk: "exec",
    schema: {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    const command = str(args.command, "command");
    if (!SHELL_ALLOWLIST.has(command)) throw new Error(`command not allowed: ${command}`);
    const argv = Array.isArray(args.args) ? args.args.map((a) => String(a)) : [];
    const outside = argv.find(escapesWorkspace);
    if (outside !== undefined)
      throw new Error(`argument not allowed: ${outside} is outside the workspace`);
    const dir = mkdtempSync(join(tmpdir(), "henosis-ws-"));
    try {
      const ws = ctx.session.state(ctx.branch).workspace;
      for (const [path, hash] of Object.entries(ws)) {
        const content = ctx.session.store.get(hash) ?? "";
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      const r = spawnSync(command, argv, {
        cwd: dir,
        // The server's own environment (keys, the database, the vault's secret) stays here.
        env: shellEnv(dir),
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 1 << 20,
      });
      const out = `${r.stdout ?? ""}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`.trim();
      if (r.error) throw r.error;
      return `exit ${r.status}\n${out.slice(0, 8000)}`;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
};

export const deploy: ToolImpl = {
  spec: {
    name: "deploy",
    description:
      "Deploy the workspace to an environment. Irreversible; requires a quorum of approvers.",
    risk: "irreversible",
    schema: {
      type: "object",
      properties: { env: { type: "string" } },
      required: ["env"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    const env = str(args.env, "env");
    const st = ctx.session.state(ctx.branch);
    const marker = `deployed ${Object.keys(st.workspace).length} files to ${env} at seq ${st.seq}\n`;
    ctx.session.writeFile(ctx.branch, ctx.agentId, `.deployments/${env}.log`, marker);
    return marker.trim();
  },
};

/** Plan first: the agent proposes before it acts. A read-class tool, so the gate lets it through. */
export const planPropose: ToolImpl = {
  spec: {
    name: "plan.propose",
    description:
      "Propose the plan for the current goal before doing any work: two to six steps, each with a title, a line of detail, an estimate of the tokens it will take and its risk class. The people in the session rate the plan; work starts once it is approved.",
    risk: "read",
    schema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              detail: { type: "string" },
              estTokens: { type: "integer", minimum: 0 },
              risk: {
                type: "string",
                enum: ["read", "write", "exec", "external", "irreversible"],
              },
            },
            required: ["title"],
            additionalProperties: false,
          },
        },
        rationale: { type: "string" },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    if (!Array.isArray(args.steps) || args.steps.length === 0)
      throw new Error("steps must be a non-empty array");
    const steps: PlanStepInput[] = args.steps.map((raw, i) => {
      const st = (raw ?? {}) as Record<string, unknown>;
      return {
        id: typeof st.id === "string" ? st.id : undefined,
        title: str(st.title, `steps[${i}].title`),
        detail: typeof st.detail === "string" ? st.detail : "",
        estTokens: typeof st.estTokens === "number" ? st.estTokens : 0,
        risk:
          st.risk === "read" ||
          st.risk === "write" ||
          st.risk === "exec" ||
          st.risk === "external" ||
          st.risk === "irreversible"
            ? st.risk
            : "write",
      };
    });
    const ev = ctx.session.proposePlan(ctx.branch, ctx.agentId, {
      steps,
      rationale: typeof args.rationale === "string" ? args.rationale : "",
    });
    if (ev.kind !== "plan.proposed") throw new Error("plan not recorded");
    return `plan ${ev.payload.planId} proposed: ${ev.payload.steps.length} steps, about ${ev.payload.estTokens} tokens; waiting for the team's ratings`;
  },
};

/** Plan first: the agent says which step it is on; the previous step completes with its tokens. */
export const planStep: ToolImpl = {
  spec: {
    name: "plan.step",
    description:
      "Mark the step of the approved plan you are starting now. The step that was running is completed with the tokens it took.",
    risk: "read",
    schema: {
      type: "object",
      properties: { stepId: { type: "string" } },
      required: ["stepId"],
      additionalProperties: false,
    },
  },
  async run(args, ctx) {
    const stepId = str(args.stepId, "stepId");
    const ev = ctx.session.startStep(ctx.branch, ctx.agentId, null, stepId);
    const plan = activePlan(ctx.session.state(ctx.branch));
    const step = plan?.steps.find((s) => s.id === stepId);
    if (!ev) return `step ${stepId} is already running`;
    return `step ${stepId} started: ${step?.title ?? ""}`.trim();
  },
};

export function defaultTools(): ToolRegistry {
  const tools = baseTools();
  // A browser only where there is one to start: Playwright installed on this machine. It is
  // a host tool, so a server of workspaces drops it with the shell.
  const playwright = playwrightModule();
  if (playwright) tools.register(browserRead({ module: playwright }));
  return tools;
}

function baseTools(): ToolRegistry {
  return new ToolRegistry()
    .register(workspaceList)
    .register(workspaceRead)
    .register(workspaceWrite)
    .register(workspaceDelete)
    .register(shellRun)
    .register(deploy)
    .register(fleetClaim)
    .register(fleetRelease)
    .register(fleetStatus)
    .register(memoryRemember)
    .register(memoryRecall)
    .register(skillRead)
    .register(planPropose)
    .register(planStep)
    .register(webFetch)
    .register(webSend)
    .register(knowledgeSearch)
    .register(personAsk);
}
