/**
 * Claude adapter. Enabled only when an API key is available and HENOSIS_OFFLINE is off.
 * The runner records every response in the log, so a replay never reaches this file.
 */
import Anthropic from "@anthropic-ai/sdk";
import { addUsage, type Usage } from "@henosis/protocol";
import {
  CLAUDE_CODE_TOOL,
  codeBlocksOf,
  containerOf,
  executionNote,
  MAX_PAUSE_RESUMES,
  serverToolResultOf,
  serverToolUseOf,
} from "./claudeCode.js";
import type { Model, ModelRequest, ModelResponse } from "./model.js";
import {
  GUARD_SYSTEM,
  openingFor,
  systemPromptFor,
  toolNameOfWire,
  wireToolName,
} from "./prompt.js";
import { isProviderCode } from "./providerCode.js";
import { renderSkillListing } from "./skills.js";

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

/** HENOSIS_OFFLINE blocks every provider call; `0`, `false` and `no` mean it is not set. */
export function offlineFromEnv(): boolean {
  const v = (process.env.HENOSIS_OFFLINE ?? "").trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "no";
}

export function claudeAvailable(): boolean {
  return (
    !offlineFromEnv() && Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)
  );
}

/**
 * A client that calls the provider with one given key (a workspace's own), never the
 * environment's. `baseURL` is a test's seam: a stand-in for the provider on this machine.
 */
export function claudeClientFor(apiKey: string, baseURL?: string): Anthropic {
  return new Anthropic({ apiKey, authToken: null, ...(baseURL ? { baseURL, maxRetries: 0 } : {}) });
}

/** A Claude model that runs on one given key. */
export function claudeModelFor(
  apiKey: string,
  model: string = DEFAULT_CLAUDE_MODEL,
  baseURL?: string,
): ClaudeModel {
  return new ClaudeModel(model || DEFAULT_CLAUDE_MODEL, claudeClientFor(apiKey, baseURL));
}

/** True when the provider turned the key itself down (wrong, revoked, or not allowed to do this). */
export function claudeKeyRefused(err: unknown): boolean {
  return (
    err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError
  );
}

export type KeyCheck =
  | { ok: true }
  | { ok: false; reason: "refused" | "unreachable" | "model"; message: string };

/**
 * Ask the provider whether a key works, without spending a token: list one model with it (and,
 * when a model id is named, look that model up). `refused` is the provider saying no to the
 * key; `model` is a key that works but cannot see the model named; `unreachable` is anything
 * else (the network, the provider being down), which says nothing about the key.
 */
export async function checkClaudeKey(apiKey: string, model?: string): Promise<KeyCheck> {
  const client = claudeClientFor(apiKey);
  try {
    await client.models.list({ limit: 1 });
  } catch (err) {
    if (claudeKeyRefused(err))
      return { ok: false, reason: "refused", message: "Anthropic did not accept this key." };
    return {
      ok: false,
      reason: "unreachable",
      message: "Anthropic could not be reached to check the key. Try again in a moment.",
    };
  }
  if (model) {
    try {
      await client.models.retrieve(model);
    } catch (err) {
      if (err instanceof Anthropic.NotFoundError || claudeKeyRefused(err))
        return { ok: false, reason: "model", message: `This key cannot use the model ${model}.` };
      return {
        ok: false,
        reason: "unreachable",
        message: "Anthropic could not be reached to check the model. Try again in a moment.",
      };
    }
  }
  return { ok: true };
}

/** The models a key can use, newest first, as the provider lists them. */
export async function listClaudeModels(apiKey: string): Promise<{ id: string; name: string }[]> {
  const out: { id: string; name: string }[] = [];
  for await (const m of claudeClientFor(apiKey).models.list({ limit: 100 }))
    out.push({ id: m.id, name: m.display_name });
  return out;
}

export class ClaudeModel implements Model {
  readonly name: string;
  readonly provider = "anthropic";
  /** The Messages API has a sandboxed code execution tool (claudeCode.ts). */
  readonly runsCode = true;
  private readonly client: Anthropic;

  constructor(model: string = DEFAULT_CLAUDE_MODEL, client?: Anthropic) {
    this.name = model;
    this.client = client ?? new Anthropic();
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (req.guard) {
      // The guard's screen: one question, one line back, no tools.
      const answer = await this.client.messages.create({
        model: this.name,
        max_tokens: 200,
        system: GUARD_SYSTEM,
        messages: [{ role: "user", content: req.intentText }],
      });
      const said = answer.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      return { text: said.trim(), toolCalls: [], done: true, usage: usageOf(answer.usage) };
    }
    const tools: Anthropic.Tool[] = req.tools.map((t) => ({
      name: wireToolName(t.name),
      description: `${t.description} (risk: ${t.risk})`,
      input_schema: t.schema as Anthropic.Tool.InputSchema,
    }));
    const system = req.system ?? systemPromptFor(req);
    // Team skills ride in the system prompt, after the cached part: names and descriptions only.
    const skills = req.skills?.length ? renderSkillListing(req.skills, "skill__read") : "";
    const opening = openingFor(req);
    // Code at the provider (claudeCode.ts): offered when the workspace turned it on.
    const offerCode = req.providerCode === true;
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: opening }];
    /** Executions of this turn told in words, for a request that no longer offers the tool. */
    const notes: string[] = [];
    const earlier: ModelResponse["toolCalls"] = [];
    for (const entry of req.transcript) {
      if (entry.role === "assistant") {
        const content: Anthropic.ContentBlockParam[] = [];
        if (entry.text) content.push({ type: "text", text: entry.text });
        for (const c of entry.toolCalls) {
          earlier.push(c);
          if (isProviderCode(c)) {
            // What the provider ran goes back as the block it sent; its result follows it below.
            if (offerCode)
              content.push(serverToolUseOf(c) as unknown as Anthropic.ContentBlockParam);
            continue;
          }
          content.push({
            type: "tool_use",
            id: c.id,
            name: wireToolName(c.name),
            input: c.args,
          });
        }
        if (content.length) messages.push({ role: "assistant", content });
      } else {
        const ran = (id: string) => earlier.find((c) => c.id === id && isProviderCode(c));
        for (const r of entry.results) {
          const call = ran(r.callId);
          if (!call) continue;
          if (!offerCode) {
            notes.push(executionNote(call, r));
            continue;
          }
          // A sandbox result belongs to the assistant's own message, right after its call.
          const last = messages[messages.length - 1];
          if (last?.role === "assistant" && Array.isArray(last.content))
            last.content.push(
              serverToolResultOf(call, r) as unknown as Anthropic.ContentBlockParam,
            );
        }
        const ours = entry.results.filter((r) => !ran(r.callId));
        if (ours.length)
          messages.push({
            role: "user",
            content: ours.map(
              (r): Anthropic.ToolResultBlockParam => ({
                type: "tool_result",
                tool_use_id: r.callId,
                content: r.output,
                is_error: !r.ok,
              }),
            ),
          });
      }
    }
    if (notes.length) messages.push({ role: "user", content: notes.join("\n\n") });
    const params = {
      model: this.name,
      max_tokens: 16000,
      system: [
        { type: "text" as const, text: system, cache_control: { type: "ephemeral" as const } },
        ...(skills ? [{ type: "text" as const, text: skills }] : []),
      ],
      tools: offerCode ? [...tools, CLAUDE_CODE_TOOL as unknown as Anthropic.Tool] : tools,
      messages,
    };
    // The sandbox the turn's earlier code ran in: sent back so its files are still there.
    let container = offerCode ? containerOf(earlier) : null;
    const ask = () =>
      this.client.messages.create({
        ...params,
        ...(container ? { container } : {}),
      } as Anthropic.MessageCreateParamsNonStreaming);
    let response = await ask();
    let usage = usageOf(response.usage);
    const content: unknown[] = [...response.content];
    const containerIn = (r: Anthropic.Message) =>
      (r as { container?: { id?: string } | null }).container?.id ?? null;
    container = containerIn(response) ?? container;
    // A long turn of sandbox work is paused by the provider: it goes on when the response is
    // sent back as it was. Bounded, so a provider that keeps pausing cannot hold a turn open.
    for (let i = 0; i < MAX_PAUSE_RESUMES && response.stop_reason === "pause_turn"; i++) {
      messages.push({ role: "assistant", content: response.content });
      response = await ask();
      usage = addUsage(usage, usageOf(response.usage));
      content.push(...response.content);
      container = containerIn(response) ?? container;
    }
    if (response.stop_reason === "refusal") {
      const details = (response as { stop_details?: { category?: string | null } | null })
        .stop_details;
      return {
        text: `The model declined to continue (${details?.category ?? "unspecified"}).`,
        toolCalls: [],
        done: true,
        usage,
      };
    }
    let text = "";
    const toolCalls: ModelResponse["toolCalls"] = [];
    for (const block of content as Anthropic.ContentBlock[]) {
      if (block.type === "text") text += block.text;
      if (block.type === "tool_use") {
        const name = toolNameOfWire(block.name);
        const spec = req.tools.find((t) => t.name === name);
        toolCalls.push({
          id: block.id,
          name,
          args: (block.input ?? {}) as Record<string, unknown>,
          risk: spec?.risk ?? "irreversible",
        });
      }
    }
    const code = offerCode ? codeBlocksOf(content, this.provider, container) : null;
    if (response.stop_reason === "pause_turn")
      text += `${text ? "\n" : ""}The provider paused this work ${MAX_PAUSE_RESUMES + 1} times. The turn stops here.`;
    if (code?.dropped)
      text += `${text ? "\n" : ""}${code.dropped} more executions in this call are not listed one by one.`;
    const done = toolCalls.length === 0 && /^DONE$/m.test(text.trim());
    return {
      text: text.trim(),
      toolCalls,
      done,
      usage,
      ...(code?.executions.length ? { executions: code.executions } : {}),
      ...(code?.late.length ? { lateResults: code.late } : {}),
    };
  }
}

/** The Messages API's counts, as the log records them; cache fields are null on older models. */
export function usageOf(u: Anthropic.Usage | null | undefined): Usage {
  // The provider's own count of the code it ran in its sandbox (claudeCode.ts); absent on most calls.
  const runs = (u as { server_tool_use?: { code_execution_requests?: number } | null } | null)
    ?.server_tool_use?.code_execution_requests;
  return {
    input: u?.input_tokens ?? 0,
    output: u?.output_tokens ?? 0,
    cacheRead: u?.cache_read_input_tokens ?? 0,
    cacheWrite: u?.cache_creation_input_tokens ?? 0,
    ...(typeof runs === "number" && runs > 0 ? { codeRuns: runs } : {}),
  };
}
