/**
 * The OpenAI-compatible adapter: one `Model` over the Chat Completions wire format with tool
 * calling, for every provider that speaks it. OpenAI itself, Google Gemini through its
 * OpenAI-compatible endpoint, and any base URL a workspace gives (OpenRouter, Mistral, Groq, a
 * company's own vLLM or Ollama serving open-source models).
 *
 * It uses `fetch` and nothing else. The request is rendered from the same `ModelRequest` the
 * Claude adapter reads (prompt.ts), tool calls keep the provider's ids so a result goes back
 * to the call it answers, and the provider's token counts become the log's `Usage`. A redirect
 * is never followed: an endpoint that answers one is reported, so a key is only ever sent to
 * the host the workspace named. Model ids are never invented here: `listOpenAICompatModels`
 * reads them from the provider's own `GET <base>/models`.
 */
import type { ToolCall, Usage } from "@henosis/protocol";
import type { KeyCheck } from "./claude.js";
import type { Model, ModelRequest, ModelResponse } from "./model.js";
import {
  GUARD_SYSTEM,
  openingFor,
  systemPromptFor,
  toolNameOfWire,
  wireToolName,
} from "./prompt.js";
import { renderSkillListing, SKILL_READ_TOOL } from "./skills.js";

export const OPENAI_BASE_URL = "https://api.openai.com/v1";
/** Google's OpenAI-compatible endpoint for Gemini. */
export const GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

/** How long one call may take before it is given up; a turn's model call, not a stream. */
const COMPLETE_TIMEOUT_MS = 10 * 60_000;
/** How long a key check or a model list may take. */
const LIST_TIMEOUT_MS = 20_000;

export interface OpenAICompatEndpoint {
  /** The API root, without a trailing slash: `<baseUrl>/chat/completions`, `<baseUrl>/models`. */
  baseUrl: string;
  apiKey: string;
  /** How requests are sent; global `fetch` by default (a server passes a guarded one, tests a stub). */
  fetch?: typeof fetch | undefined;
  /** The provider's name in sentences a person reads ("OpenAI did not accept this key."). */
  label?: string | undefined;
}

export interface OpenAICompatOptions extends OpenAICompatEndpoint {
  model: string;
  /** What the log records as the provider of every call; `openai` by default. */
  provider?: string | undefined;
  timeoutMs?: number | undefined;
}

/** A provider's answer that was not a completion: its status, and whether it refused the key. */
export class OpenAICompatError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** True for 401 and 403: the provider turned the key itself down. */
    readonly refused: boolean,
  ) {
    super(message);
    this.name = "OpenAICompatError";
  }
}

/** True when the provider turned the key itself down (wrong, revoked, or not allowed to do this). */
export function openaiCompatKeyRefused(err: unknown): boolean {
  return err instanceof OpenAICompatError && err.refused;
}

// ---- the wire format ---------------------------------------------------------------------

interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type WireMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: WireToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface WireRequest {
  model: string;
  messages: WireMessage[];
  tools?: {
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[];
}

/**
 * A `ModelRequest` as a Chat Completions request. Every assistant entry keeps its tool calls
 * with their ids, and every call is answered by a `tool` message before the next assistant
 * message, which the format requires: a call the transcript holds no result for is answered
 * with a line saying so, so one missing result cannot make the provider reject the turn.
 */
export function toChatRequest(req: ModelRequest, model: string): WireRequest {
  const messages: WireMessage[] = [
    {
      role: "system",
      // A host's own question answers under its own prompt; team skills are listed after it.
      content: [
        req.system ?? systemPromptFor(req),
        req.skills?.length ? renderSkillListing(req.skills, wireToolName(SKILL_READ_TOOL)) : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    },
    { role: "user", content: openingFor(req) },
  ];
  /** Calls the last assistant message made that no tool message has answered yet. */
  let owed: string[] = [];
  const settle = () => {
    for (const id of owed)
      messages.push({ role: "tool", tool_call_id: id, content: "ERROR: no result was recorded" });
    owed = [];
  };
  for (const entry of req.transcript) {
    if (entry.role === "assistant") {
      settle();
      const calls: WireToolCall[] = entry.toolCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: wireToolName(c.name), arguments: JSON.stringify(c.args ?? {}) },
      }));
      messages.push(
        calls.length
          ? { role: "assistant", content: entry.text || null, tool_calls: calls }
          : { role: "assistant", content: entry.text },
      );
      owed = calls.map((c) => c.id);
    } else {
      for (const r of entry.results) {
        // A result for a call nobody made would be rejected by the provider: it is left out.
        if (!owed.includes(r.callId)) continue;
        owed = owed.filter((id) => id !== r.callId);
        messages.push({
          role: "tool",
          tool_call_id: r.callId,
          // The format has no error flag on a tool message, so a failure says so in its text.
          content: r.ok ? r.output : `ERROR: ${r.output}`,
        });
      }
    }
  }
  settle();
  const out: WireRequest = { model, messages };
  // Some servers reject an empty tool list, so it is left out when there is nothing to call.
  if (req.tools.length)
    out.tools = req.tools.map((t) => ({
      type: "function",
      function: {
        name: wireToolName(t.name),
        description: `${t.description} (risk: ${t.risk})`,
        parameters: t.schema,
      },
    }));
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

/** A message's text: a string, or the text parts of a list of parts. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : "")).join("");
}

/** A tool call's arguments: the JSON object the provider wrote, or nothing when it is not one. */
function argsOf(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    // Cut off or malformed: the tool then says which argument it is missing, and the model retries.
    return {};
  }
}

/**
 * The provider's counts as the log records them. Chat Completions counts cached prompt tokens
 * inside `prompt_tokens`; the log keeps what a budget counts (`input`) apart from cache reads,
 * so they are taken out. The format reports no cache writes.
 */
export function usageOfChat(u: unknown): Usage {
  if (!isRecord(u)) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const details = isRecord(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const prompt = num(u.prompt_tokens);
  const cached = Math.min(prompt, num(details.cached_tokens));
  return {
    input: prompt - cached,
    output: num(u.completion_tokens),
    cacheRead: cached,
    cacheWrite: 0,
  };
}

/**
 * A Chat Completions response as a `ModelResponse`. Tool calls keep the provider's ids; a
 * call without one, or with an id already used in this answer (some compatible servers do
 * both), gets one made from the turn and its place so results still find their call. The
 * risk of a call is the tool's own; a tool the session does not know is `irreversible`, so
 * it is asked about before anything runs.
 */
export function fromChatResponse(body: unknown, req: ModelRequest): ModelResponse {
  const usage = usageOfChat(isRecord(body) ? body.usage : null);
  const choices = isRecord(body) && Array.isArray(body.choices) ? body.choices : [];
  const choice = isRecord(choices[0]) ? choices[0] : null;
  if (!choice)
    throw new OpenAICompatError("The provider answered without a completion.", 200, false);
  const message = isRecord(choice.message) ? choice.message : {};
  const finish = typeof choice.finish_reason === "string" ? choice.finish_reason : "";
  const text = textOf(message.content).trim();
  if (finish === "content_filter" || (typeof message.refusal === "string" && !text)) {
    const why = typeof message.refusal === "string" && message.refusal.trim();
    return {
      text: why || "The model declined to continue (content filter).",
      toolCalls: [],
      done: true,
      usage,
    };
  }
  const toolCalls: ToolCall[] = [];
  const seen = new Set<string>();
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const [i, raw] of rawCalls.entries()) {
    if (!isRecord(raw) || !isRecord(raw.function)) continue;
    const wire = typeof raw.function.name === "string" ? raw.function.name : "";
    if (!wire) continue;
    const name = toolNameOfWire(wire);
    const given = typeof raw.id === "string" ? raw.id : "";
    const id =
      given && !seen.has(given) ? given : `call_t${req.turn}_s${req.transcript.length}_${i}`;
    seen.add(id);
    toolCalls.push({
      id,
      name,
      args: argsOf(raw.function.arguments),
      risk: req.tools.find((t) => t.name === name)?.risk ?? "irreversible",
    });
  }
  if (finish === "length" && !text && toolCalls.length === 0)
    return {
      text: "The model's answer was cut off at its output limit before it said anything.",
      toolCalls: [],
      done: false,
      usage,
    };
  const done = toolCalls.length === 0 && /^DONE$/m.test(text);
  return { text, toolCalls, done, usage };
}

// ---- the calls ---------------------------------------------------------------------------

function rootOf(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function labelOf(e: Pick<OpenAICompatEndpoint, "label">): string {
  return e.label?.trim() || "The provider";
}

/** What the provider said went wrong, shortened: its `error.message`, or the start of the body. */
function reasonOf(body: string): string {
  let said = body;
  try {
    const parsed: unknown = JSON.parse(body);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const err = isRecord(first) ? first.error : null;
    if (isRecord(err) && typeof err.message === "string") said = err.message;
    else if (typeof err === "string") said = err;
  } catch {
    // not JSON: the start of the body is all there is
  }
  return said.replace(/\s+/g, " ").trim().slice(0, 300);
}

async function send(
  e: OpenAICompatEndpoint,
  path: string,
  init: { method: "GET" | "POST"; body?: string; timeoutMs: number },
): Promise<Response> {
  const doFetch = e.fetch ?? fetch;
  const res = await doFetch(`${rootOf(e.baseUrl)}${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${e.apiKey}`,
      accept: "application/json",
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: init.body }),
    // The key goes to the host the workspace named and nowhere a redirect points.
    redirect: "manual",
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  if (res.status === 401 || res.status === 403)
    throw new OpenAICompatError(`${labelOf(e)} did not accept this key.`, res.status, true);
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))
    throw new OpenAICompatError(
      `${labelOf(e)} answered with a redirect, which is not followed. Give the endpoint's final URL.`,
      res.status || null,
      false,
    );
  if (!res.ok) {
    const said = reasonOf(await res.text().catch(() => ""));
    throw new OpenAICompatError(
      `${labelOf(e)} answered ${res.status}${said ? `: ${said}` : "."}`,
      res.status,
      false,
    );
  }
  return res;
}

async function jsonOf(e: OpenAICompatEndpoint, res: Response): Promise<unknown> {
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new OpenAICompatError(
      `${labelOf(e)} answered with something that is not JSON. Is this an OpenAI-compatible endpoint?`,
      res.status,
      false,
    );
  }
}

export class OpenAICompatModel implements Model {
  readonly name: string;
  readonly provider: string;
  private readonly endpoint: OpenAICompatEndpoint;
  private readonly timeoutMs: number;

  constructor(opts: OpenAICompatOptions) {
    this.name = opts.model;
    this.provider = opts.provider ?? "openai";
    this.endpoint = {
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      fetch: opts.fetch,
      label: opts.label,
    };
    this.timeoutMs = opts.timeoutMs ?? COMPLETE_TIMEOUT_MS;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (req.guard) {
      // The guard's screen (guard.ts): one question, one line back, no tools.
      const asked = await send(this.endpoint, "/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: this.name,
          messages: [
            { role: "system", content: GUARD_SYSTEM },
            { role: "user", content: req.intentText },
          ],
        }),
        timeoutMs: this.timeoutMs,
      });
      const answer = fromChatResponse(await jsonOf(this.endpoint, asked), req);
      return { ...answer, toolCalls: [], done: true };
    }
    const res = await send(this.endpoint, "/chat/completions", {
      method: "POST",
      body: JSON.stringify(toChatRequest(req, this.name)),
      timeoutMs: this.timeoutMs,
    });
    return fromChatResponse(await jsonOf(this.endpoint, res), req);
  }
}

/**
 * The models a key can use, as the provider lists them at `GET <base>/models`: newest first
 * where the provider says when each was made, else in its own order. The list is whatever
 * the provider serves, chat models and others alike; the admin picks.
 */
export async function listOpenAICompatModels(
  e: OpenAICompatEndpoint,
): Promise<{ id: string; name: string }[]> {
  const res = await send(e, "/models", { method: "GET", timeoutMs: LIST_TIMEOUT_MS });
  const body = await jsonOf(e, res);
  const rows =
    isRecord(body) && Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : [];
  const out: { id: string; name: string; created: number }[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    const name =
      typeof row.display_name === "string" && row.display_name
        ? row.display_name
        : typeof row.name === "string" && row.name
          ? row.name
          : row.id;
    out.push({ id: row.id, name, created: typeof row.created === "number" ? row.created : 0 });
  }
  if (out.some((m) => m.created > 0)) out.sort((a, b) => b.created - a.created);
  return out.slice(0, 500).map(({ id, name }) => ({ id, name }));
}

/**
 * Ask the provider whether a key works, without spending a token: list its models (and, when
 * a model id is named, look for it in the list). `refused` is the provider saying no to the
 * key; `model` is a key that works but is not offered the model named; `unreachable` is
 * anything else (the network, a wrong URL, the provider being down), which says nothing
 * about the key.
 */
export async function checkOpenAICompatKey(
  e: OpenAICompatEndpoint,
  model?: string,
): Promise<KeyCheck> {
  let models: { id: string }[];
  try {
    models = await listOpenAICompatModels(e);
  } catch (err) {
    if (openaiCompatKeyRefused(err))
      return { ok: false, reason: "refused", message: `${labelOf(e)} did not accept this key.` };
    const said = err instanceof OpenAICompatError ? ` ${err.message}` : "";
    return {
      ok: false,
      reason: "unreachable",
      message: `${labelOf(e)} could not be reached to check the key.${said || " Try again in a moment."}`,
    };
  }
  // A provider that lists nothing says nothing about a model either: the first call will.
  if (model && models.length > 0 && !models.some((m) => m.id === model))
    return { ok: false, reason: "model", message: `This key cannot use the model ${model}.` };
  return { ok: true };
}
