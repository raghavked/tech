/**
 * A small Model Context Protocol client for a remote server over the streamable HTTP
 * transport (docs/24_connectors.md). A connector is such a server: the agent's tools in a
 * tracker, a mailbox, a docs system.
 *
 * WHAT IS SPOKEN
 *
 *   JSON-RPC 2.0 over POST to one URL: `initialize`, the `notifications/initialized` note,
 *   `tools/list` (every page) and `tools/call`. Every request says it accepts a JSON answer
 *   and an event stream, and reads either: one JSON-RPC message, or the `data:` lines of a
 *   stream until the answer to its own id. After `initialize` every request carries the
 *   protocol version the server agreed to (`MCP-Protocol-Version`) and the session id the
 *   server gave, when it gave one (`Mcp-Session-Id`); a session the server has forgotten (404)
 *   is opened once more.
 *
 * WHAT IS NOT
 *
 *   No stdio transport (nothing here starts a process), no server-to-client requests
 *   (sampling, elicitation, roots), no `resources/read` or prompts, no long-lived GET stream,
 *   and no OAuth flow: the credential is a header the workspace gave. A resource a tool's own
 *   answer embeds is read (connected.ts): that is how a document comes back from a connector.
 *
 * Every byte goes through the workspace firewall: the caller hands in the `Net` (egress.ts),
 * so a call inside a tool is recorded in the session and a refusal is the firewall's sentence.
 */
import { type CarriedDocument, documentsOf, returnedOf } from "./connected.js";
import { EgressRefused, type Net } from "./egress.js";

/** The protocol revision asked for; a server may answer with an older one it speaks. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";
/** The revisions this client can speak with: all share the calls it makes. */
export const MCP_SUPPORTED_VERSIONS: readonly string[] = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** How long one call to a connector may take. */
export const MCP_TIMEOUT_MS = 20_000;
/** How much of an answer is read. */
export const MCP_MAX_BYTES = 2 * 1024 * 1024;
/** How many tools of a connector are kept. */
export const MCP_MAX_TOOLS = 100;

export interface McpTool {
  name: string;
  description: string;
  /** The JSON schema of the arguments, as the server gave it. */
  inputSchema: Record<string, unknown>;
  /** The server's `readOnlyHint` annotation; a tool without it is taken to write. */
  readOnly: boolean;
}

export interface McpEndpoint {
  url: string;
  /** The credential and anything else the workspace set, lower-case names. */
  headers?: Record<string, string>;
}

export type McpErrorCode = "auth" | "http" | "protocol" | "rpc" | "unreachable";

/** A connector that did not do what was asked; `message` is a sentence a person can read. */
export class McpError extends Error {
  constructor(
    readonly code: McpErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "McpError";
  }
}

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** The JSON-RPC messages of an event stream body: the `data:` lines of each event, joined. */
export function sseMessages(body: string): unknown[] {
  const out: unknown[] = [];
  for (const block of body.replace(/\r\n?/g, "\n").split(/\n\n+/)) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data.trim()) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // A line that is not JSON is not a message of this protocol.
    }
  }
  return out;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "the connector";
  }
}

/** A tool as `tools/list` gave it, or null when it does not read as one. */
function toolOf(raw: unknown): McpTool | null {
  if (!isRecord(raw) || typeof raw.name !== "string") return null;
  const name = raw.name.trim();
  if (!name || name.length > 128) return null;
  const annotations = isRecord(raw.annotations) ? raw.annotations : {};
  return {
    name,
    description: typeof raw.description === "string" ? raw.description.slice(0, 1000) : "",
    inputSchema: isRecord(raw.inputSchema) ? raw.inputSchema : { type: "object" },
    readOnly: annotations.readOnlyHint === true,
  };
}

/** The text of a `tools/call` result: its text parts, the text of a resource it embeds, and a word for anything else. */
export function toolResultText(result: unknown): { text: string; isError: boolean } {
  const r = isRecord(result) ? result : {};
  const parts: string[] = [];
  for (const item of Array.isArray(r.content) ? r.content : []) {
    if (!isRecord(item)) continue;
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    // A document the answer embeds is text the agent asked for: it reads it as it reads the rest.
    else if (
      item.type === "resource" &&
      isRecord(item.resource) &&
      typeof item.resource.text === "string"
    )
      parts.push(item.resource.text);
    else if (typeof item.type === "string") parts.push(`(${item.type}, not shown as text)`);
  }
  if (!parts.length && r.structuredContent !== undefined)
    parts.push(JSON.stringify(r.structuredContent));
  return { text: parts.join("\n").trim(), isError: r.isError === true };
}

/** One connector's conversation with its server. Holds the session; opens it when first needed. */
export class McpClient {
  private session: { version: string; id: string | null } | null = null;
  private counter = 0;

  constructor(private readonly endpoint: () => McpEndpoint) {}

  /** Forget the session: the next call opens a new one (the URL or the credential changed). */
  reset(): void {
    this.session = null;
  }

  /** Open a session: the version the server agreed to, and what it calls itself. */
  async initialize(net: Net): Promise<{ version: string; server: string }> {
    this.session = null;
    const result = await this.rpc(net, "initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "henosis", version: "1" },
    });
    const r = isRecord(result.value) ? result.value : {};
    const version = typeof r.protocolVersion === "string" ? r.protocolVersion : "";
    if (!MCP_SUPPORTED_VERSIONS.includes(version))
      throw new McpError(
        "protocol",
        `${hostOf(this.endpoint().url)} speaks protocol version ${version || "(none)"}, which is not one this client knows.`,
      );
    this.session = { version, id: result.sessionId };
    // The server is told the client is ready; a server that needs no such note answers anything.
    await this.rpc(net, "notifications/initialized", undefined, true).catch((err: unknown) => {
      if (err instanceof EgressRefused) throw err;
    });
    const info = isRecord(r.serverInfo) ? r.serverInfo : {};
    return { version, server: typeof info.name === "string" ? info.name.slice(0, 120) : "" };
  }

  /** Every tool the server lists, page after page, up to `MCP_MAX_TOOLS`. */
  async listTools(net: Net): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10 && tools.length < MCP_MAX_TOOLS; page++) {
      const result = await this.call(net, "tools/list", cursor ? { cursor } : {});
      const r = isRecord(result) ? result : {};
      for (const raw of Array.isArray(r.tools) ? r.tools : []) {
        const tool = toolOf(raw);
        if (tool && !tools.some((t) => t.name === tool.name)) tools.push(tool);
      }
      cursor = typeof r.nextCursor === "string" && r.nextCursor ? r.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools.slice(0, MCP_MAX_TOOLS);
  }

  /**
   * Call one tool. A tool's own failure (`isError`) comes back as text with `isError` set.
   * `documents` are the documents the answer carried and `returned` what came back by name
   * (connected.ts); both are empty for a failure.
   */
  async callTool(
    net: Net,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    text: string;
    isError: boolean;
    documents: CarriedDocument[];
    returned: { count: number; ids: string[] };
  }> {
    const result = await this.call(net, "tools/call", { name, arguments: args });
    const said = toolResultText(result);
    return {
      ...said,
      documents: said.isError ? [] : documentsOf(result),
      returned: said.isError ? { count: 0, ids: [] } : returnedOf(result),
    };
  }

  /** A request inside a session: opened when there is none, and once more when the server forgot it. */
  private async call(net: Net, method: string, params: unknown): Promise<unknown> {
    if (!this.session) await this.initialize(net);
    try {
      return (await this.rpc(net, method, params)).value;
    } catch (err) {
      if (!(err instanceof McpError) || err.status !== 404 || !this.session?.id) throw err;
      await this.initialize(net);
      return (await this.rpc(net, method, params)).value;
    }
  }

  private async rpc(
    net: Net,
    method: string,
    params: unknown,
    notification = false,
  ): Promise<{ value: unknown; sessionId: string | null }> {
    const { url, headers: own } = this.endpoint();
    const host = hostOf(url);
    this.counter += 1;
    const id = this.counter;
    const headers: Record<string, string> = {
      ...own,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.session) {
      headers["mcp-protocol-version"] = this.session.version;
      if (this.session.id) headers["mcp-session-id"] = this.session.id;
    }
    const message = {
      jsonrpc: "2.0",
      ...(notification ? {} : { id }),
      method,
      ...(params === undefined ? {} : { params }),
    };
    let res: Awaited<ReturnType<Net["request"]>>;
    try {
      res = await net.request({
        url,
        method: "POST",
        headers,
        body: JSON.stringify(message),
        timeoutMs: MCP_TIMEOUT_MS,
        maxBytes: MCP_MAX_BYTES,
      });
    } catch (err) {
      // The firewall's refusal is its own sentence and the runner records it: it passes as it is.
      if (err instanceof EgressRefused) throw err;
      throw new McpError(
        "unreachable",
        `The connector at ${host} did not answer: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const sessionId = res.headers["mcp-session-id"] ?? null;
    if (res.status === 401 || res.status === 403)
      throw new McpError(
        "auth",
        `The connector at ${host} refused the credential (${res.status}). Check its token.`,
        res.status,
      );
    if (res.status < 200 || res.status >= 300)
      throw new McpError("http", `The connector at ${host} answered ${res.status}.`, res.status);
    if (notification) return { value: null, sessionId };
    const text = res.body.toString("utf8");
    const type = (res.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    let messages: unknown[];
    if (type === "text/event-stream") messages = sseMessages(text);
    else {
      try {
        const parsed: unknown = JSON.parse(text);
        messages = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        throw new McpError(
          "protocol",
          `The connector at ${host} did not answer in the protocol: its reply is not JSON.`,
        );
      }
    }
    const answer = messages.find((m): m is RpcMessage => isRecord(m) && m.id === id);
    if (!answer)
      throw new McpError(
        "protocol",
        res.truncated
          ? `The connector at ${host} sent more than can be read in one answer.`
          : `The connector at ${host} did not answer the call.`,
      );
    if (answer.error) {
      const said = typeof answer.error.message === "string" ? answer.error.message : "an error";
      throw new McpError("rpc", `The connector at ${host} said: ${said.slice(0, 300)}`);
    }
    return { value: answer.result, sessionId };
  }
}
