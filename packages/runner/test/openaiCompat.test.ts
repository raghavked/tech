/**
 * The OpenAI-compatible adapter (openaiCompat.ts): the request and the response mapped both
 * ways, and the calls themselves against a stub of the provider on this machine. No test here
 * reaches a real provider.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRequest, ToolSpec, TranscriptEntry } from "../src/model.js";
import {
  checkOpenAICompatKey,
  fromChatResponse,
  listOpenAICompatModels,
  OpenAICompatError,
  OpenAICompatModel,
  openaiCompatKeyRefused,
  toChatRequest,
  usageOfChat,
} from "../src/openaiCompat.js";

const TOOLS: ToolSpec[] = [
  {
    name: "fs.write",
    description: "Write a file",
    risk: "write",
    schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
  {
    name: "shell.exec",
    description: "Run a command",
    risk: "exec",
    schema: { type: "object", properties: { command: { type: "string" } } },
  },
];

function request(over: Partial<ModelRequest> = {}): ModelRequest {
  return {
    title: "Tax lines",
    intent: {
      goal: null,
      steers: {},
      constraints: [],
      control: "running",
      interrupt: false,
      contendedScopes: [],
    },
    intentText: "GOAL: add tax lines to the invoice",
    planFirst: false,
    plan: null,
    needsPlan: false,
    history: [],
    files: ["invoice.ts"],
    transcript: [],
    tools: TOOLS,
    turn: 3,
    newDirectives: ["Ana [steer/goal]: add tax lines to the invoice"],
    ...over,
  } as ModelRequest;
}

describe("a request as Chat Completions", () => {
  it("opens with the system prompt and the session's brief, and names the tools without dots", () => {
    const wire = toChatRequest(request(), "house-model");
    expect(wire.model).toBe("house-model");
    expect(wire.messages).toHaveLength(2);
    expect(wire.messages[0]).toMatchObject({ role: "system" });
    expect((wire.messages[0] as { content: string }).content).toContain("Henosis session");
    const opening = (wire.messages[1] as { content: string }).content;
    expect(wire.messages[1]?.role).toBe("user");
    expect(opening).toContain("Session: Tax lines");
    expect(opening).toContain("GOAL: add tax lines to the invoice");
    expect(opening).toContain("Workspace files: invoice.ts");
    expect(wire.tools?.map((t) => t.function.name)).toEqual(["fs__write", "shell__exec"]);
    expect(wire.tools?.[0]).toMatchObject({
      type: "function",
      function: { description: "Write a file (risk: write)", parameters: TOOLS[0]?.schema },
    });
  });

  it("leaves the tool list out when there is nothing to call, and speaks as a council member", () => {
    const wire = toChatRequest(
      request({
        tools: [],
        council: { persona: "Careful with money." } as ModelRequest["council"],
      }),
      "m",
    );
    expect("tools" in wire).toBe(false);
    const system = (wire.messages[0] as { content: string }).content;
    expect(system).toContain("Henosis council");
    expect(system).toContain("Your manner: Careful with money.");
  });

  it("keeps every tool call's id, and answers each call before the next assistant message", () => {
    const transcript: TranscriptEntry[] = [
      {
        role: "assistant",
        text: "Writing both files.",
        toolCalls: [
          { id: "call_a", name: "fs.write", args: { path: "a.ts", content: "1" }, risk: "write" },
          { id: "call_b", name: "shell.exec", args: { command: "ls" }, risk: "exec" },
        ],
      },
      {
        role: "tool",
        results: [
          { callId: "call_a", ok: true, output: "wrote a.ts" },
          { callId: "call_b", ok: false, output: "denied by Bo" },
          // A result nobody asked for is not sent: the provider would reject the whole turn.
          { callId: "call_zzz", ok: true, output: "stray" },
        ],
      },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "call_c", name: "fs.write", args: {}, risk: "write" }],
      },
      // No result was recorded for call_c: the request still answers it.
      { role: "assistant", text: "Done with that.", toolCalls: [] },
    ];
    const { messages } = toChatRequest(request({ transcript }), "m");
    expect(messages.slice(2)).toEqual([
      {
        role: "assistant",
        content: "Writing both files.",
        tool_calls: [
          {
            id: "call_a",
            type: "function",
            function: { name: "fs__write", arguments: '{"path":"a.ts","content":"1"}' },
          },
          {
            id: "call_b",
            type: "function",
            function: { name: "shell__exec", arguments: '{"command":"ls"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_a", content: "wrote a.ts" },
      { role: "tool", tool_call_id: "call_b", content: "ERROR: denied by Bo" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_c", type: "function", function: { name: "fs__write", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_c", content: "ERROR: no result was recorded" },
      { role: "assistant", content: "Done with that." },
    ]);
  });
});

describe("a Chat Completions answer as a response", () => {
  const answer = (message: Record<string, unknown>, finish = "stop", usage?: unknown) => ({
    id: "chatcmpl-1",
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  });

  it("reads the text, every tool call with its id, arguments and the tool's own risk", () => {
    const res = fromChatResponse(
      answer(
        {
          content: "Two things to do.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "fs__write", arguments: '{"path":"a.ts","content":"x"}' },
            },
            {
              id: "call_2",
              type: "function",
              function: { name: "shell__exec", arguments: '{"command":"pnpm test"}' },
            },
            // A tool the session does not offer is asked about before anything runs.
            { id: "call_3", type: "function", function: { name: "net__post", arguments: "{}" } },
          ],
        },
        "tool_calls",
        { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
      ),
      request(),
    );
    expect(res.text).toBe("Two things to do.");
    expect(res.done).toBe(false);
    expect(res.toolCalls).toEqual([
      { id: "call_1", name: "fs.write", args: { path: "a.ts", content: "x" }, risk: "write" },
      { id: "call_2", name: "shell.exec", args: { command: "pnpm test" }, risk: "exec" },
      { id: "call_3", name: "net.post", args: {}, risk: "irreversible" },
    ]);
    expect(res.usage).toEqual({ input: 120, output: 30, cacheRead: 0, cacheWrite: 0 });
  });

  it("gives a call without an id, or with one already used, an id of its own", () => {
    const res = fromChatResponse(
      answer({
        content: null,
        tool_calls: [
          { id: "", type: "function", function: { name: "fs__write", arguments: "{}" } },
          { id: "same", type: "function", function: { name: "fs__write", arguments: "{" } },
          {
            id: "same",
            type: "function",
            function: { name: "fs__write", arguments: { path: "p" } },
          },
        ],
      }),
      request(),
    );
    const ids = res.toolCalls.map((c) => c.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids[1]).toBe("same");
    expect(ids.every((id) => id.length > 0)).toBe(true);
    // Arguments that are not a JSON object are empty; ones already an object are taken as they are.
    expect(res.toolCalls.map((c) => c.args)).toEqual([{}, {}, { path: "p" }]);
  });

  it("knows DONE, a text in parts, a refusal, a filtered answer and one cut off", () => {
    expect(fromChatResponse(answer({ content: "All in.\nDONE" }), request()).done).toBe(true);
    expect(fromChatResponse(answer({ content: "Not DONE yet" }), request()).done).toBe(false);
    expect(
      fromChatResponse(
        answer({
          content: [
            { type: "text", text: "Part one. " },
            { type: "text", text: "Two." },
          ],
        }),
        request(),
      ).text,
    ).toBe("Part one. Two.");
    expect(
      fromChatResponse(answer({ content: null, refusal: "I cannot." }), request()),
    ).toMatchObject({ text: "I cannot.", done: true, toolCalls: [] });
    expect(fromChatResponse(answer({ content: "" }, "content_filter"), request())).toMatchObject({
      done: true,
      text: "The model declined to continue (content filter).",
    });
    expect(fromChatResponse(answer({ content: null }, "length"), request())).toMatchObject({
      done: false,
      toolCalls: [],
    });
    expect(() => fromChatResponse({ choices: [] }, request())).toThrow(OpenAICompatError);
  });

  it("counts cached prompt tokens apart from what a budget counts", () => {
    expect(
      usageOfChat({
        prompt_tokens: 1000,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 800 },
      }),
    ).toEqual({ input: 200, output: 50, cacheRead: 800, cacheWrite: 0 });
    expect(usageOfChat(undefined)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(usageOfChat({ prompt_tokens: "many" })).toMatchObject({ input: 0, output: 0 });
  });
});

/** A stand-in for a provider, on this machine: it answers what the test queues and keeps what it was sent. */
class StubProvider {
  readonly seen: { method: string; path: string; auth: string | undefined; body: unknown }[] = [];
  readonly queue: { status: number; body: unknown; headers?: Record<string, string> }[] = [];
  models: unknown = { object: "list", data: [] };
  private server: Server | null = null;
  url = "";

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void read(req).then((raw) => {
        const path = req.url ?? "";
        this.seen.push({
          method: req.method ?? "",
          path,
          auth: req.headers.authorization,
          body: raw ? JSON.parse(raw) : null,
        });
        if (req.headers.authorization !== "Bearer good-key") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Incorrect API key provided" } }));
          return;
        }
        if (path === "/v1/models" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(this.models));
          return;
        }
        const next = this.queue.shift() ?? { status: 500, body: { error: "nothing queued" } };
        res.writeHead(next.status, { "content-type": "application/json", ...next.headers });
        res.end(typeof next.body === "string" ? next.body : JSON.stringify(next.body));
      });
    });
    await new Promise<void>((done) => this.server?.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    await new Promise((done) => this.server?.close(done));
  }
}

function read(req: IncomingMessage): Promise<string> {
  return new Promise((done) => {
    let raw = "";
    req.on("data", (c: Buffer) => {
      raw += c.toString("utf8");
    });
    req.on("end", () => done(raw));
  });
}

describe("the adapter against a provider", () => {
  let stub: StubProvider;
  beforeEach(async () => {
    stub = new StubProvider();
    await stub.start();
  });
  afterEach(async () => {
    await stub.stop();
  });
  const model = (key = "good-key") =>
    new OpenAICompatModel({
      // A trailing slash on the base URL is the same endpoint.
      baseUrl: `${stub.url}/`,
      apiKey: key,
      model: "house-model",
      provider: "custom",
      label: "The house endpoint",
    });

  it("carries a multi-tool turn there and back, each result to the call it answers", async () => {
    stub.queue.push({
      status: 200,
      body: {
        choices: [
          {
            message: {
              role: "assistant",
              content: "Writing, then checking.",
              tool_calls: [
                {
                  id: "call_w",
                  type: "function",
                  function: { name: "fs__write", arguments: '{"path":"tax.ts","content":"x"}' },
                },
                {
                  id: "call_x",
                  type: "function",
                  function: { name: "shell__exec", arguments: '{"command":"pnpm test"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 40 },
      },
    });
    stub.queue.push({
      status: 200,
      body: {
        choices: [{ message: { role: "assistant", content: "DONE" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 300,
          completion_tokens: 2,
          prompt_tokens_details: { cached_tokens: 180 },
        },
      },
    });
    const m = model();
    expect(m.name).toBe("house-model");
    expect(m.provider).toBe("custom");
    const first = await m.complete(request());
    expect(first.toolCalls.map((c) => [c.id, c.name, c.risk])).toEqual([
      ["call_w", "fs.write", "write"],
      ["call_x", "shell.exec", "exec"],
    ]);
    // The runner rebuilds the turn from the log as one assistant entry per call, each with its result.
    const transcript: TranscriptEntry[] = first.toolCalls.flatMap((call, i): TranscriptEntry[] => [
      { role: "assistant", text: first.text, toolCalls: [call] },
      {
        role: "tool",
        results: [{ callId: call.id, ok: i === 0, output: i === 0 ? "wrote" : "2 failed" }],
      },
    ]);
    const second = await m.complete(request({ transcript }));
    expect(second).toMatchObject({ text: "DONE", done: true, toolCalls: [] });
    expect(second.usage).toEqual({ input: 120, output: 2, cacheRead: 180, cacheWrite: 0 });
    expect(stub.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "POST /v1/chat/completions",
      "POST /v1/chat/completions",
    ]);
    expect(stub.seen[0]?.auth).toBe("Bearer good-key");
    const sent = stub.seen[1]?.body as { model: string; messages: Record<string, unknown>[] };
    expect(sent.model).toBe("house-model");
    expect(sent.messages.slice(2).map((x) => [x.role, x.tool_call_id ?? null, x.content])).toEqual([
      ["assistant", null, "Writing, then checking."],
      ["tool", "call_w", "wrote"],
      ["assistant", null, "Writing, then checking."],
      ["tool", "call_x", "ERROR: 2 failed"],
    ]);
    const calls = sent.messages
      .filter((x) => x.role === "assistant")
      .map((x) => (x.tool_calls as { id: string }[]).map((c) => c.id));
    expect(calls).toEqual([["call_w"], ["call_x"]]);
  });

  it("says when the key was refused, and passes any other failure on with the provider's words", async () => {
    const refused = await model("bad-key")
      .complete(request())
      .catch((err: unknown) => err);
    expect(openaiCompatKeyRefused(refused)).toBe(true);
    expect((refused as Error).message).toBe("The house endpoint did not accept this key.");
    // The provider's own message (which may quote the key back) is not passed on for a refusal.
    expect((refused as Error).message).not.toContain("Incorrect");
    stub.queue.push({
      status: 429,
      body: { error: { message: "Rate limit reached for requests" } },
    });
    const limited = await model()
      .complete(request())
      .catch((err: unknown) => err);
    expect(openaiCompatKeyRefused(limited)).toBe(false);
    expect((limited as OpenAICompatError).status).toBe(429);
    expect((limited as Error).message).toBe(
      "The house endpoint answered 429: Rate limit reached for requests",
    );
    stub.queue.push({ status: 200, body: "<html>welcome</html>" });
    await expect(model().complete(request())).rejects.toThrow(/not JSON/);
  });

  it("does not follow a redirect, so the key goes only where the workspace pointed", async () => {
    const other = new StubProvider();
    await other.start();
    try {
      stub.queue.push({
        status: 302,
        body: "",
        headers: { location: `${other.url}/chat/completions` },
      });
      await expect(model().complete(request())).rejects.toThrow(/redirect, which is not followed/);
      expect(other.seen).toHaveLength(0);
    } finally {
      await other.stop();
    }
  });

  it("lists the provider's models and checks a key without spending a token", async () => {
    stub.models = {
      object: "list",
      data: [
        { id: "old-model", object: "model", created: 100 },
        { id: "org/new-model", object: "model", created: 300, display_name: "New model" },
        { id: "old-model", object: "model", created: 100 },
        { object: "model" },
      ],
    };
    const endpoint = { baseUrl: stub.url, apiKey: "good-key", label: "The house endpoint" };
    expect(await listOpenAICompatModels(endpoint)).toEqual([
      { id: "org/new-model", name: "New model" },
      { id: "old-model", name: "old-model" },
    ]);
    expect(stub.seen.at(-1)).toMatchObject({ method: "GET", path: "/v1/models" });
    expect(await checkOpenAICompatKey(endpoint)).toEqual({ ok: true });
    expect(await checkOpenAICompatKey(endpoint, "org/new-model")).toEqual({ ok: true });
    expect(await checkOpenAICompatKey(endpoint, "missing-model")).toMatchObject({
      ok: false,
      reason: "model",
    });
    expect(await checkOpenAICompatKey({ ...endpoint, apiKey: "bad-key" })).toEqual({
      ok: false,
      reason: "refused",
      message: "The house endpoint did not accept this key.",
    });
    // Nothing chat-shaped was asked: a check costs nothing.
    expect(stub.seen.some((s) => s.path.includes("chat"))).toBe(false);
    // A provider that lists nothing says nothing about a model.
    stub.models = { data: [] };
    expect(await checkOpenAICompatKey(endpoint, "anything")).toEqual({ ok: true });
  });

  it("calls an endpoint that is not there unreachable, which says nothing about the key", async () => {
    const gone = {
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "good-key",
      label: "The house endpoint",
    };
    expect(await checkOpenAICompatKey(gone)).toMatchObject({ ok: false, reason: "unreachable" });
  });

  it("sends through the fetch it is given", async () => {
    const urls: string[] = [];
    const m = new OpenAICompatModel({
      baseUrl: "https://provider.invalid/v1",
      apiKey: "k",
      model: "m",
      fetch: async (input, init) => {
        urls.push(String(input));
        expect(init?.redirect).toBe("manual");
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] }),
          { status: 200 },
        );
      },
    });
    expect((await m.complete(request())).text).toBe("hello");
    expect(m.provider).toBe("openai");
    expect(urls).toEqual(["https://provider.invalid/v1/chat/completions"]);
  });
});
