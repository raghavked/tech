/**
 * Model interface. The runner builds a request from session state; a model returns text and
 * tool calls. Outputs are recorded in the log so replays never call a model.
 */
import type { CouncilMember, CouncilRound, CouncilStance } from "@henosis/chat";
import type { Intent } from "@henosis/kernel";
import type { PlanStatus, RiskClass, ToolCall, ToolResult, Usage } from "@henosis/protocol";
import type { ConnectorListing } from "./connectors.js";
import type { GuardQuestion } from "./guard.js";
import type { LateProviderResult, ProviderExecution } from "./providerCode.js";
import type { SkillListing } from "./skills.js";

/** What a member model said in an earlier round, as the next round reads it. */
export interface CouncilAnswer {
  member: CouncilMember;
  round: CouncilRound;
  index: number;
  text: string;
  stance: CouncilStance | null;
}

/**
 * A council round as one member model sees it (docs/19_council.md). Set on a request when the
 * model speaks in a council rather than works in a session: the scripted model answers it
 * deterministically, the Claude model from the member's persona.
 */
export interface CouncilContext {
  councilId: string;
  task: string;
  round: CouncilRound;
  index: number;
  /** The member this request is for. */
  member: CouncilMember;
  chair: CouncilMember;
  members: CouncilMember[];
  /** Everything said in earlier rounds, oldest first; empty in the individual round. */
  answers: CouncilAnswer[];
  /** Private instructions to this member that it has not cited yet. */
  instructions: { by: string; text: string }[];
  /** The member's persona from its profile; empty for the default manner. */
  persona: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  risk: RiskClass;
  /** JSON schema for the arguments. */
  schema: Record<string, unknown>;
}

export type TranscriptEntry =
  | { role: "assistant"; text: string; toolCalls: ToolCall[] }
  | { role: "tool"; results: ToolResult[] };

/** The plan as the model sees it: which step is running, which are left. */
export interface PlanView {
  id: string;
  goal: string;
  status: PlanStatus;
  steps: { id: string; title: string; status: "pending" | "running" | "done" }[];
}

export interface ModelRequest {
  title: string;
  intent: Intent;
  intentText: string;
  /** Plan first: the session wants a plan before any work. */
  planFirst: boolean;
  /** The active plan for the goal, or null; the model proposes one when `needsPlan`. */
  plan: PlanView | null;
  needsPlan: boolean;
  /** Summaries of previous turns, oldest first. */
  history: string[];
  /** Files currently in the workspace. */
  files: string[];
  /** Tool calls and results so far in this turn. */
  transcript: TranscriptEntry[];
  tools: ToolSpec[];
  /** Deterministic per-turn seed (turn number). */
  turn: number;
  /** New directives this epoch, rendered for the model. */
  newDirectives: string[];
  /** Set when the model speaks in a council round instead of working in a session. */
  council?: CouncilContext;
  /**
   * Set when the model is asked the guard's one question about an outbound write (guard.ts)
   * instead of working: `intentText` is the question, and the answer is one line, ALLOW or
   * ASK: with a reason.
   */
  guard?: GuardQuestion;
  /**
   * Team skills (docs/22_skills.md): the names and descriptions of the active skills in the
   * session's scope, told to the model in its system prompt; a body is loaded with `skill.read`.
   * Absent when there are none.
   */
  skills?: SkillListing[];
  /**
   * The session's connectors (docs/24_connectors.md): the ones in use with their tools, and the
   * ones set aside with the reason. The same is in `intentText` as words. Absent when none.
   */
  connectors?: ConnectorListing[];
  /**
   * Code at the provider (providerCode.ts): the workspace lets the model run code in its
   * provider's own sandbox, and this call may. A model that cannot (`runsCode`) ignores it.
   */
  providerCode?: boolean;
  /**
   * A host's own one-off question (the server drafting a skill from a session): the system
   * prompt to answer under, in place of the session's. The question is `intentText`.
   */
  system?: string;
}

export interface ModelResponse {
  text: string;
  toolCalls: ToolCall[];
  /** True when the model believes the current goal is complete. */
  done: boolean;
  /**
   * True when the model cannot go on until the team decides (a step it needed was refused):
   * the turn ends blocked, not done, and the next turn waits for a new word from a person.
   */
  stopped?: boolean;
  /** What the call cost, as the provider counted it; the scripted model synthesises it. */
  usage?: Usage;
  /**
   * Code the provider ran in its own sandbox during the call (providerCode.ts), in order. The
   * runner records each and runs none of them.
   */
  executions?: ProviderExecution[];
  /** Results the provider handed back for executions an earlier call of the turn began. */
  lateResults?: LateProviderResult[];
}

export interface Model {
  readonly name: string;
  /**
   * Whose API the model is called through (`anthropic`, `openai`, `google`, `custom`), recorded
   * beside the usage of every call so spend can be read by provider. Absent on the scripted
   * stand-in, which calls nobody.
   */
  readonly provider?: string | undefined;
  /** True when the provider has a sandbox of its own the model can run code in (providerCode.ts). */
  readonly runsCode?: boolean | undefined;
  complete(req: ModelRequest): Promise<ModelResponse>;
}
