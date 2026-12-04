/**
 * The Messages API's code execution tool, as the Claude adapter uses it (providerCode.ts says
 * what the feature is). Written against Anthropic's documentation of the tool:
 *
 *   - The tool is declared as `{ type: "code_execution_20260521", name: "code_execution" }`.
 *     No beta header is needed.
 *   - The model's use of it arrives as a `server_tool_use` block (`bash_code_execution` with
 *     `input.command`, or `text_editor_code_execution` with a file operation) and its result as
 *     a `bash_code_execution_tool_result`, `text_editor_code_execution_tool_result` or
 *     `code_execution_tool_result` block naming the same id. An error is a result whose content
 *     has a type ending in `_error` and an `error_code`.
 *   - When the model calls one of our tools beside it, the execution comes back WITHOUT its
 *     result; the result opens a later response, once our tools' results were sent. So a result
 *     may answer a call an earlier response began (`late` below).
 *   - A response names the sandbox (`container.id`); sending it back keeps the files of the
 *     turn. A long turn stops with `pause_turn` and goes on when the response is sent back as
 *     it was (claude.ts does that, a bounded number of times).
 *   - `usage.server_tool_use.code_execution_requests` counts the executions. The provider bills
 *     sandbox time by the hour and does not report a cost per execution.
 *
 * The installed SDK predates these blocks in its types, so they are read here as plain JSON
 * with narrow shapes of our own, and sent with a cast. Tested against a stand-in server this
 * repository runs itself, never against the provider.
 */
import type { ToolCall, ToolResult } from "@henosis/protocol";
import {
  boundedCode,
  isProviderCode,
  type LateProviderResult,
  MAX_EXECUTIONS_PER_CALL,
  PROVIDER_RAW_LIMIT,
  type ProviderCodeArgs,
  type ProviderCodeResult,
  type ProviderExecution,
  providerCodeCall,
} from "./providerCode.js";

export const CLAUDE_CODE_TOOL = { type: "code_execution_20260521", name: "code_execution" };

/** How many times a paused turn is sent back before the adapter gives up. */
export const MAX_PAUSE_RESUMES = 5;

const BASH = "bash_code_execution";
const EDITOR = "text_editor_code_execution";
const SERVER_TOOLS = new Set([BASH, EDITOR, "code_execution"]);
const RESULT_TYPES = new Set([
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
  "code_execution_tool_result",
]);

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The result block type a tool's result arrives under when nothing else was recorded. */
function resultTypeOf(tool: string): string {
  if (tool === BASH) return "bash_code_execution_tool_result";
  if (tool === EDITOR) return "text_editor_code_execution_tool_result";
  return "code_execution_tool_result";
}

/** The code of an execution as a person reads it, and which input field held it. */
function codeOf(tool: string, input: Json): { code: string; field: string | null } {
  if (tool === BASH) return { code: str(input.command), field: "command" };
  if (tool === EDITOR) {
    const head = `${str(input.command) || "edit"} ${str(input.path)}`.trim();
    if (typeof input.file_text === "string")
      return { code: `${head}\n${input.file_text}`, field: null };
    return { code: head, field: null };
  }
  return { code: str(input.code), field: "code" };
}

/** A JSON value with every long string in it shortened, so its shape survives a bound. */
function shortened(v: unknown, limit: number): unknown {
  if (typeof v === "string") return v.length > limit ? v.slice(0, limit) : v;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => shortened(x, limit));
  if (isRecord(v))
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shortened(x, limit)]));
  return v;
}

/** One result block as the log keeps it. */
function resultOf(block: Json, path: string): ProviderCodeResult {
  const type = str(block.type);
  const content = isRecord(block.content) ? block.content : {};
  const kind = str(content.type);
  const keep = (): string | undefined => {
    let raw = JSON.stringify({ type, content });
    if (raw.length > PROVIDER_RAW_LIMIT)
      raw = JSON.stringify({ type, content: shortened(content, 4000) });
    return raw.length <= PROVIDER_RAW_LIMIT ? raw : undefined;
  };
  if (kind.endsWith("_error"))
    return {
      ok: false,
      output: `The provider's sandbox did not run this (${str(content.error_code) || "no reason given"}).`,
      raw: keep(),
    };
  if (kind === "text_editor_code_execution_view_result")
    return { ok: true, output: boundedCode(str(content.content)) || "(empty)", raw: keep() };
  if (kind === "text_editor_code_execution_create_result")
    return {
      ok: true,
      output: `${content.is_file_update === true ? "Updated" : "Created"} ${path || "the file"} in the sandbox.`,
      raw: keep(),
    };
  if (kind === "text_editor_code_execution_str_replace_result")
    return {
      ok: true,
      output:
        boundedCode((Array.isArray(content.lines) ? content.lines : []).map(String).join("\n")) ||
        `Edited ${path || "the file"} in the sandbox.`,
      raw: keep(),
    };
  // Plain output: what the code printed, the errors it printed, and how it ended.
  const code = typeof content.return_code === "number" ? content.return_code : 0;
  const parts = [str(content.stdout)];
  if (str(content.stderr)) parts.push(`[stderr]\n${str(content.stderr)}`);
  if (code !== 0) parts.push(`[exit ${code}]`);
  const output = boundedCode(parts.filter(Boolean).join("\n")) || "(no output)";
  // The usual block is rebuilt from the output alone; any other kind keeps its own shape.
  const usual = type === "bash_code_execution_tool_result" && kind === "bash_code_execution_result";
  return { ok: code === 0, output, ...(usual ? {} : { raw: keep() }) };
}

export interface CodeBlocks {
  executions: ProviderExecution[];
  late: LateProviderResult[];
  /** Executions past `MAX_EXECUTIONS_PER_CALL`, which are not recorded one by one. */
  dropped: number;
}

/**
 * The executions in the content of one model call (every response of it, in order): each
 * `server_tool_use` of the code tool with the result that names it, and the results that name
 * a call this content does not hold.
 */
export function codeBlocksOf(
  content: readonly unknown[],
  provider: string,
  container: string | null,
): CodeBlocks {
  const out: CodeBlocks = { executions: [], late: [], dropped: 0 };
  const byId = new Map<string, { exec: ProviderExecution; path: string }>();
  for (const raw of content) {
    if (!isRecord(raw)) continue;
    const type = str(raw.type);
    if (type === "server_tool_use" && SERVER_TOOLS.has(str(raw.name)) && str(raw.id)) {
      if (byId.size >= MAX_EXECUTIONS_PER_CALL) {
        out.dropped += 1;
        continue;
      }
      const tool = str(raw.name);
      const input = isRecord(raw.input) ? raw.input : {};
      const { code, field } = codeOf(tool, input);
      // The field that holds the code is kept once, as `code`; the rest of the input beside it.
      const rest = field
        ? Object.fromEntries(Object.entries(input).filter(([k]) => k !== field))
        : input;
      const args: ProviderCodeArgs & { field?: string } = {
        provider,
        tool,
        code,
        input: shortened(rest, 4000) as Json,
        ...(field ? { field } : {}),
        ...(container ? { container } : {}),
      };
      const exec: ProviderExecution = { call: providerCodeCall(str(raw.id), args) };
      byId.set(str(raw.id), { exec, path: str(input.path) });
      out.executions.push(exec);
    } else if (RESULT_TYPES.has(type) && str(raw.tool_use_id)) {
      const hit = byId.get(str(raw.tool_use_id));
      if (hit) hit.exec.result = resultOf(raw, hit.path);
      else out.late.push({ callId: str(raw.tool_use_id), ...resultOf(raw, "") });
    }
  }
  return out;
}

/** The sandbox the turn's earlier executions ran in, from the transcript's calls. */
export function containerOf(calls: readonly ToolCall[]): string | null {
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i] as ToolCall;
    if (isProviderCode(c) && typeof c.args.container === "string" && c.args.container)
      return c.args.container;
  }
  return null;
}

/** A recorded execution as the block the provider sent: its `server_tool_use`. */
export function serverToolUseOf(call: ToolCall): Json {
  const a = call.args;
  const input = isRecord(a.input) ? { ...a.input } : {};
  if (typeof a.field === "string") input[a.field] = str(a.code);
  return { type: "server_tool_use", id: call.id, name: str(a.tool) || BASH, input };
}

/** A recorded result as the block the provider sent, or one of the same shape rebuilt from the output. */
export function serverToolResultOf(call: ToolCall, result: ToolResult): Json {
  if (result.raw) {
    try {
      const kept = JSON.parse(result.raw) as Json;
      if (isRecord(kept) && str(kept.type) && isRecord(kept.content))
        return { type: kept.type, tool_use_id: call.id, content: kept.content };
    } catch {
      // A raw block that does not read falls back to the plain shape below.
    }
  }
  const tool = str(call.args.tool) || BASH;
  if (tool === EDITOR)
    return {
      type: resultTypeOf(tool),
      tool_use_id: call.id,
      content: {
        type: "text_editor_code_execution_view_result",
        file_type: "text",
        content: result.output,
        num_lines: result.output.split("\n").length,
        start_line: 1,
        total_lines: result.output.split("\n").length,
      },
    };
  return {
    type: resultTypeOf(tool),
    tool_use_id: call.id,
    content: {
      type: tool === BASH ? "bash_code_execution_result" : "code_execution_result",
      stdout: result.output,
      stderr: "",
      return_code: result.ok ? 0 : 1,
      content: [],
    },
  };
}

/** An execution in words, for a request that no longer offers the tool. */
export function executionNote(call: ToolCall, result: ToolResult | undefined): string {
  return [
    "Earlier in this turn this code was run in the provider's sandbox:",
    str(call.args.code),
    result ? `It returned:\n${result.output}` : "Its output was not handed back.",
  ].join("\n");
}
