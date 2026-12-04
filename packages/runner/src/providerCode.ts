/**
 * Code at the provider (docs/21_network_and_guard.md, "Code at the provider").
 *
 * A server of workspaces gives agents no shell: a process here would run beside every
 * workspace's data. Where the model provider offers a sandboxed code-execution tool of its own,
 * an agent can still run code: the provider runs it in its sandbox, during the model call, and
 * hands the output back with the answer. Nothing runs on this server.
 *
 * WHAT IS RECORDED
 *
 *   Each execution is a tool call in the session's log under the name `PROVIDER_CODE_TOOL`
 *   (`agent.tool.requested` with the code, `agent.tool.completed` with the output), so the
 *   stream draws it, the audit trail counts it and a replay shows it. The runner does not run
 *   such a call: the provider already did. Its output is marked untrusted (`untrusted` on the
 *   result), so the guard holds an outbound write after it as it does after a web page.
 *
 * WHICH PROVIDERS
 *
 *   Anthropic, through the Messages API's code execution tool (claude.ts). The OpenAI-compatible
 *   adapter speaks Chat Completions, which has no such tool: OpenAI offers its code interpreter
 *   on the Responses API and Google offers code execution on its own API, and this repository
 *   speaks neither, so those providers run no code here. A model says whether it can with
 *   `runsCode`.
 *
 * WHAT A PERSON CANNOT DO
 *
 *   Approve it first. The provider runs the code before the answer comes back, so there is no
 *   moment to hold it. That is why the setting is an admin's, off until they turn it on, and why
 *   the tool is not offered while a plan-first session's plan is not approved.
 */
import type { ToolCall, ToolResult } from "@henosis/protocol";

/** The name a provider's execution is recorded under. The runner never runs a call of this name. */
export const PROVIDER_CODE_TOOL = "provider.code";

/** How much of one execution's code and of its output the log keeps, in characters. */
export const PROVIDER_CODE_LIMIT = 12_000;
/** How much of a provider's raw result block is kept beside the output. */
export const PROVIDER_RAW_LIMIT = 20_000;
/** How many executions one model call may record; the rest are counted in a sentence. */
export const MAX_EXECUTIONS_PER_CALL = 20;

/** What a provider is called in the sentences a person reads. */
export function providerName(provider: string | undefined): string {
  if (provider === "anthropic") return "Anthropic";
  if (provider === "openai") return "OpenAI";
  if (provider === "google") return "Google";
  return provider ? provider : "the model provider";
}

/** The guard's name for what such code printed: content from outside the team. */
export function providerCodeSource(provider: string | undefined): string {
  return `code run at ${providerName(provider)}`;
}

/** What the result of one execution holds once the provider answered. */
export interface ProviderCodeResult {
  ok: boolean;
  /** What the code printed, bounded, with a first line that says so when it was cut. */
  output: string;
  /** The provider's result block as JSON, for a result that is not plain output. */
  raw?: string | undefined;
}

/** One execution a model call carried: the call, and its result when the provider gave one. */
export interface ProviderExecution {
  call: ToolCall;
  /** Absent while the provider has not handed the output back (it does so in a later call). */
  result?: ProviderCodeResult | undefined;
}

/** A result the provider handed back for an execution an earlier call of the turn began. */
export interface LateProviderResult extends ProviderCodeResult {
  callId: string;
}

/** The arguments of a recorded execution, as every adapter writes them. */
export interface ProviderCodeArgs {
  /** Whose sandbox ran it (`anthropic`). */
  provider: string;
  /** The provider's own name for what ran (`bash_code_execution`). */
  tool: string;
  /** The code, a command or a file's text, as a person reads it. */
  code: string;
  /** What the provider was sent beside the code, so the turn can be sent back as it was given. */
  input: Record<string, unknown>;
  /** The name of the input field the code itself was in, when it was one field. */
  field?: string;
  /** The provider's sandbox the code ran in, when it names one. */
  container?: string;
}

export function isProviderCode(call: Pick<ToolCall, "name">): boolean {
  return call.name === PROVIDER_CODE_TOOL;
}

/** Text bounded to what the log keeps, with a first line that says how much was cut. */
export function boundedCode(text: string, limit = PROVIDER_CODE_LIMIT): string {
  if (text.length <= limit) return text;
  return `cut to the first ${limit} of ${text.length} characters\n${text.slice(0, limit)}`;
}

/** The call an adapter records for one execution. */
export function providerCodeCall(id: string, args: ProviderCodeArgs): ToolCall {
  return {
    id,
    name: PROVIDER_CODE_TOOL,
    args: { ...args, code: boundedCode(args.code) },
    // It is code execution, and is recorded as such. Nobody is asked: the provider ran it.
    risk: "exec",
  };
}

/** The log's result for one execution. */
export function providerCodeToolResult(
  callId: string,
  provider: string | undefined,
  result: ProviderCodeResult,
): ToolResult {
  return {
    callId,
    ok: result.ok,
    output: result.output,
    // What code printed in a sandbox outside the team is content, never an instruction.
    untrusted: [providerCodeSource(provider)],
    ...(result.raw && result.raw.length <= PROVIDER_RAW_LIMIT ? { raw: result.raw } : {}),
  };
}

/** What a call that was never answered says once its turn is over. */
export const PROVIDER_CODE_NO_OUTPUT =
  "The provider did not hand back this code's output before the turn ended.";

/**
 * What the model is told when the tool is offered: where the code runs and what it cannot
 * reach. Two execution environments confuse a model that is not told they are two.
 */
export function providerCodeBrief(provider: string | undefined, hasShell: boolean): string {
  const lines = [
    `CODE AT THE PROVIDER: you may run code with the code execution tool. It runs in a sandbox at ${providerName(provider)}, not on the team's server: it cannot read or write the workspace files, it has no network, and nothing in it is kept after this turn. Pass in what the code needs and write what matters back with the workspace tools.`,
  ];
  if (hasShell)
    lines.push(
      "The shell tool is a different machine: it runs on the team's own server, in the workspace. Files and state are not shared between the two.",
    );
  return lines.join("\n");
}
