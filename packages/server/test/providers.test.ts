/**
 * Model providers (keys.ts, models.ts, endpoints.ts, providersApi.ts): a workspace connects
 * keys for several providers, picks a default, and its sessions and councils run on them.
 * No test here reaches a real provider: OpenAI and a custom endpoint are a stub http server
 * on this machine, spoken to through the real adapter; Anthropic is a stub model.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_BRANCH, type UsageReport } from "@henosis/protocol";
import {
  defaultTools,
  type KeyCheck,
  type Model,
  type ModelRequest,
  OpenAICompatModel,
  ScriptedModel,
} from "@henosis/runner";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assertEndpoint,
  cleanBaseUrl,
  EndpointError,
  guardedFetch,
  privateAddress,
  type Resolver,
} from "../src/endpoints.js";
import { cleanKeyFor, KEYS_DOC, KeyVault } from "../src/keys.js";
import { type KeyedEndpoint, ModelFactory } from "../src/models.js";
import type { ProvidersView } from "../src/providersApi.js";
import { HenosisServer } from "../src/server.js";
import { FileStore } from "../src/store/index.js";

const SECRET = "a-test-secret-of-enough-length";
const ANT_KEY = "sk-ant-api03-GOODGOODGOODGOODGOODGOODGOODGOOD-good";
const OAI_KEY = "sk-proj-OPENAIOPENAIOPENAIOPENAIOPENAI-oai1";
const BAD_KEY = "sk-proj-BADBADBADBADBADBADBADBADBADBADBAD-nope";

function read(req: IncomingMessage): Promise<string> {
  return new Promise((done) => {
    let raw = "";
    req.on("data", (c: Buffer) => {
      raw += c.toString("utf8");
    });
    req.on("end", () => done(raw));
  });
}

/** A stand-in for an OpenAI-compatible provider on this machine. */
class StubProvider {
  readonly seen: { method: string; path: string; auth: string | undefined; model?: string }[] = [];
  /** The keys it accepts; anything else is answered 401. */
  accepts = new Set<string>([OAI_KEY]);
  models = ["small-model", "vendor/large-model"];
  /** When set, every request is answered with a redirect there. */
  redirectTo: string | null = null;
  private server: Server | null = null;
  url = "";
  port = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void read(req).then((raw) => {
        const body = raw
          ? (JSON.parse(raw) as { model?: string; messages?: { content: string }[] })
          : null;
        this.seen.push({
          method: req.method ?? "",
          path: req.url ?? "",
          auth: req.headers.authorization,
          ...(body?.model ? { model: body.model } : {}),
        });
        const send = (status: number, out: unknown, headers: Record<string, string> = {}) => {
          res.writeHead(status, { "content-type": "application/json", ...headers });
          res.end(JSON.stringify(out));
        };
        if (this.redirectTo) return send(302, {}, { location: this.redirectTo });
        const key = (req.headers.authorization ?? "").replace(/^Bearer /, "");
        if (!this.accepts.has(key))
          return send(401, { error: { message: `Incorrect API key: ${key}` } });
        if (req.url === "/v1/models")
          return send(200, {
            object: "list",
            data: this.models.map((id) => ({ id, object: "model" })),
          });
        const council = (body?.messages?.[0]?.content ?? "").includes("council");
        return send(200, {
          choices: [
            {
              message: {
                role: "assistant",
                content: council ? `AGREE\nFrom ${body?.model}: start small.` : "All set.\nDONE",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        });
      });
    });
    await new Promise<void>((done) => this.server?.listen(0, "127.0.0.1", done));
    this.port = (this.server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${this.port}/v1`;
  }

  async stop(): Promise<void> {
    await new Promise((done) => this.server?.close(done));
  }
}

// ---- where a custom endpoint may point ---------------------------------------------------

describe("where a workspace's own endpoint may point", () => {
  const strict = { allowPrivate: false };
  const own = { allowPrivate: true };
  const names: Record<string, string[]> = {
    "llm.example.com": ["93.184.216.34"],
    "both.example.com": ["93.184.216.34", "10.0.0.7"],
    "inside.example.com": ["192.168.1.20"],
    "meta.example.com": ["169.254.169.254"],
    "six.example.com": ["fd00::1"],
    localhost: ["127.0.0.1"],
  };
  const resolve: Resolver = async (host) => {
    const found = names[host];
    if (!found) throw new Error("ENOTFOUND");
    return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };

  it("knows a public address from loopback, private, link-local and metadata ones", () => {
    for (const a of [
      "127.0.0.1",
      "127.8.9.1",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fe80::1",
      "fd12:3456::1",
      "fc00::1",
      "::ffff:127.0.0.1",
      "::ffff:a00:1",
      "::ffff:169.254.169.254",
      "64:ff9b::a00:1",
      "[::1]",
    ])
      expect(`${a} ${privateAddress(a) !== null}`).toBe(`${a} true`);
    for (const a of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"])
      expect(`${a} ${privateAddress(a)}`).toBe(`${a} null`);
    expect(privateAddress("not-an-address")).toBe("not an address");
  });

  it("tidies a base URL and refuses one that is not an address to call", () => {
    expect(cleanBaseUrl(" https://llm.example.com/v1/ ", strict)).toBe(
      "https://llm.example.com/v1",
    );
    expect(cleanBaseUrl("https://llm.example.com:8443", strict)).toBe(
      "https://llm.example.com:8443",
    );
    expect(cleanBaseUrl("http://ollama:11434/v1", own)).toBe("http://ollama:11434/v1");
    for (const bad of [
      "",
      "llm.example.com/v1",
      "ftp://llm.example.com",
      "file:///etc/passwd",
      "http://llm.example.com/v1",
      "https://user:secret@llm.example.com/v1",
      "https://llm.example.com/v1?key=abc",
      "https://llm.example.com/v1#frag",
      `https://llm.example.com/${"a".repeat(400)}`,
      42,
    ])
      expect(() => cleanBaseUrl(bad, strict)).toThrow(EndpointError);
  });

  it("on a server of workspaces takes https on the public internet and nothing else", async () => {
    expect(await assertEndpoint("https://llm.example.com/v1", strict, resolve)).toBe(
      "https://llm.example.com/v1",
    );
    for (const bad of [
      "http://llm.example.com/v1",
      "https://localhost/v1",
      "https://127.0.0.1/v1",
      "https://2130706433/v1",
      "https://0x7f.0.0.1/v1",
      "https://[::1]:8080/v1",
      "https://[::ffff:10.0.0.1]/v1",
      "https://169.254.169.254/latest/meta-data",
      "https://inside.example.com/v1",
      "https://meta.example.com/v1",
      "https://six.example.com/v1",
      // One private address among a host's answers is enough.
      "https://both.example.com/v1",
      "https://nowhere.example.com/v1",
    ])
      await expect(assertEndpoint(bad, strict, resolve), bad).rejects.toThrow(EndpointError);
    await expect(assertEndpoint("https://inside.example.com/v1", strict, resolve)).rejects.toThrow(
      /a private network, which this server does not call/,
    );
  });

  it("on a one-organisation server takes http and private hosts: that is how a team reaches its own", async () => {
    expect(await assertEndpoint("http://localhost:11434/v1", own, resolve)).toBe(
      "http://localhost:11434/v1",
    );
    expect(await assertEndpoint("http://192.168.1.20:8000/v1", own, resolve)).toBe(
      "http://192.168.1.20:8000/v1",
    );
    await expect(assertEndpoint("http://nowhere.example.com/v1", own, resolve)).rejects.toThrow(
      /could not be found/,
    );
  });

  describe("at the moment of a call", () => {
    let stub: StubProvider;
    beforeEach(async () => {
      stub = new StubProvider();
      await stub.start();
    });
    afterEach(async () => {
      await stub.stop();
    });

    it("connects to the address it checked, and refuses a private one before any byte is sent", async () => {
      // The name resolves to this machine: a one-organisation server calls it.
      const toStub: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];
      const res = await guardedFetch(own, toStub)(`http://llm.example.com:${stub.port}/v1/models`, {
        headers: { authorization: `Bearer ${OAI_KEY}` },
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: unknown[] }).data).toHaveLength(2);
      expect(stub.seen).toHaveLength(1);
      // The same name on a server of workspaces: refused, and nothing reached the address.
      await expect(
        guardedFetch(strict, toStub)(`https://llm.example.com:${stub.port}/v1/models`),
      ).rejects.toThrow(/loopback, which this server does not call/);
      await expect(
        guardedFetch(strict, toStub)(`http://llm.example.com:${stub.port}/v1/models`),
      ).rejects.toThrow(/starts with https/);
      await expect(
        guardedFetch(strict)(`https://127.0.0.1:${stub.port}/v1/models`),
      ).rejects.toThrow(EndpointError);
      expect(stub.seen).toHaveLength(1);
    });

    it("holds a name that answered a public address when it was saved to what it answers now", async () => {
      let answers = 0;
      const rebinding: Resolver = async () => {
        answers++;
        return [{ address: answers === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }];
      };
      const url = `https://rebind.example.com:${stub.port}/v1`;
      // Saved while it pointed outside.
      expect(await assertEndpoint(url, strict, rebinding)).toBe(url);
      // Called after it was pointed at this machine.
      await expect(guardedFetch(strict, rebinding)(`${url}/models`)).rejects.toThrow(EndpointError);
      expect(stub.seen).toHaveLength(0);
    });

    it("follows no redirect: the answer is the redirect itself", async () => {
      const inner = new StubProvider();
      await inner.start();
      try {
        stub.redirectTo = `${inner.url}/models`;
        const res = await guardedFetch(own)(`${stub.url}/models`, {
          headers: { authorization: `Bearer ${OAI_KEY}` },
        });
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe(`${inner.url}/models`);
        expect(inner.seen).toHaveLength(0);
      } finally {
        await inner.stop();
      }
    });
  });
});

// ---- the vault and the factory -------------------------------------------------------------

/** A model that remembers which key, model id and provider it was built for. */
class Keyed implements Model {
  calls = 0;
  fail: unknown = null;
  constructor(
    readonly name: string,
    readonly apiKey: string,
    readonly endpoint: KeyedEndpoint,
  ) {}
  async complete(_req: ModelRequest) {
    this.calls++;
    if (this.fail) throw this.fail;
    return { text: "DONE", toolCalls: [], done: true };
  }
}
class Refused extends Error {}
const REQ = {} as ModelRequest;

describe("a workspace with several providers", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "henosis-providers-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const build = (opts: { offline?: boolean } = {}) => {
    const vault = new KeyVault(new FileStore(root), SECRET);
    const built: Keyed[] = [];
    const lines: string[] = [];
    const fallback = new ScriptedModel();
    const factory = new ModelFactory({
      vault,
      fallback,
      claude: () => false,
      offline: () => opts.offline ?? false,
      refused: (err) => err instanceof Refused,
      buildKeyed: (key, id, endpoint) => {
        const m = new Keyed(id, key, endpoint);
        built.push(m);
        return m;
      },
      log: (line) => lines.push(line),
    });
    return { vault, factory, built, lines, fallback };
  };
  const profile = (
    provider: "scripted" | "claude" | "openai" | "google" | "custom",
    model = "",
  ) => ({
    id: `agent:${provider}`,
    provider,
    model,
  });

  it("seals one key per provider, each under its own name, and keeps a custom endpoint's address", () => {
    const { vault } = build();
    vault.set("acme", ANT_KEY, { userId: "ana" });
    vault.set("acme", OAI_KEY, { userId: "ana", model: "small-model" }, "openai");
    vault.set(
      "acme",
      "local",
      {
        userId: "bo",
        model: "open-model:8b",
        baseUrl: "http://ollama:11434/v1",
        name: "Our Ollama",
      },
      "custom",
    );
    expect(vault.connected("acme")).toEqual(["anthropic", "openai", "custom"]);
    expect(vault.key("acme")).toBe(ANT_KEY);
    expect(vault.key("acme", "openai")).toBe(OAI_KEY);
    expect(vault.key("acme", "google")).toBeNull();
    expect(vault.describe("acme", "custom")).toMatchObject({
      connected: true,
      model: "open-model:8b",
      baseUrl: "http://ollama:11434/v1",
      name: "Our Ollama",
      last4: "ocal",
    });
    // A replaced key keeps the address and the name unless new ones are given.
    vault.set("acme", "other", { userId: "bo" }, "custom");
    expect(vault.describe("acme", "custom")).toMatchObject({
      baseUrl: "http://ollama:11434/v1",
      name: "Our Ollama",
      model: "open-model:8b",
    });
    vault.setEndpoint("acme", { baseUrl: "http://ollama:11434/api/v1" });
    expect(vault.describe("acme", "custom").baseUrl).toBe("http://ollama:11434/api/v1");
    // One provider's sealed key does not open as another's.
    const store = new FileStore(root);
    const doc = store.readDoc(KEYS_DOC) as { orgs: Record<string, Record<string, unknown>> };
    const onDisk = readFileSync(join(root, `${KEYS_DOC}.json`), "utf8");
    expect(onDisk).not.toContain(OAI_KEY);
    store.writeDoc(KEYS_DOC, { orgs: { acme: { anthropic: doc.orgs.acme?.openai } } });
    const moved = new KeyVault(new FileStore(root), SECRET);
    expect(moved.describe("acme").connected).toBe(true);
    expect(moved.key("acme")).toBeNull();
    // A custom endpoint may take any token; the others take what looks like a key.
    expect(cleanKeyFor("custom", " ollama ")).toBe("ollama");
    expect(cleanKeyFor("custom", "two words")).toBeNull();
    expect(cleanKeyFor("openai", "ollama")).toBeNull();
    expect(cleanKeyFor("openai", OAI_KEY)).toBe(OAI_KEY);
  });

  it("has a default provider: the first connected until an admin chooses, and never one that is gone", () => {
    const { vault } = build();
    expect(vault.defaultProvider("acme")).toBeNull();
    expect(vault.setDefaultProvider("acme", "openai")).toBe(false);
    vault.set("acme", OAI_KEY, { userId: "ana", model: "small-model" }, "openai");
    expect(vault.defaultProvider("acme")).toBe("openai");
    vault.set("acme", ANT_KEY, { userId: "ana" });
    // A provider that joins later does not take the default from the one that had it.
    expect(vault.defaultProvider("acme")).toBe("openai");
    const v = vault.version("acme");
    expect(vault.setDefaultProvider("acme", "anthropic")).toBe(true);
    expect(vault.version("acme")).toBeGreaterThan(v);
    expect(vault.defaultProvider("acme")).toBe("anthropic");
    expect(new KeyVault(new FileStore(root), SECRET).defaultProvider("acme")).toBe("anthropic");
    vault.setDefaultProvider("acme", "openai");
    vault.remove("acme", "openai");
    expect(vault.defaultProvider("acme")).toBe("anthropic");
    // Connected again later, it is not the default by an old choice.
    vault.set("acme", OAI_KEY, { userId: "ana" }, "openai");
    expect(vault.defaultProvider("acme")).toBe("anthropic");
  });

  it("runs each profile on the provider it names, with that provider's key, address and model", () => {
    const { vault, factory, built } = build();
    vault.set("acme", ANT_KEY, { userId: "ana", model: "house-claude" });
    vault.set("acme", OAI_KEY, { userId: "ana", model: "small-model" }, "openai");
    vault.set(
      "acme",
      "local",
      {
        userId: "ana",
        model: "open-model:8b",
        baseUrl: "http://ollama:11434/v1",
        name: "Our Ollama",
      },
      "custom",
    );
    expect(factory.usable("acme")).toEqual(["anthropic", "openai", "custom"]);
    // The workspace default: sessions, and a profile that names no provider.
    expect(factory.sessionModel("acme").name).toBe("house-claude");
    expect(factory.modelFor(profile("scripted"), "acme").name).toBe("house-claude");
    // A profile's provider, with the provider's default model or the profile's own.
    expect(factory.modelFor(profile("claude"), "acme").name).toBe("house-claude");
    expect(factory.modelFor(profile("openai"), "acme").name).toBe("small-model");
    expect(factory.modelFor(profile("openai", "vendor/large-model"), "acme").name).toBe(
      "vendor/large-model",
    );
    expect(factory.modelFor(profile("custom"), "acme").name).toBe("open-model:8b");
    const byProvider = (p: string) => built.filter((m) => m.endpoint.provider === p);
    expect(byProvider("anthropic").every((m) => m.apiKey === ANT_KEY)).toBe(true);
    expect(
      byProvider("openai").map((m) => [m.apiKey, m.endpoint.baseUrl, m.endpoint.label]),
    ).toEqual([
      [OAI_KEY, "https://api.openai.com/v1", "OpenAI"],
      [OAI_KEY, "https://api.openai.com/v1", "OpenAI"],
    ]);
    expect(
      byProvider("custom").map((m) => [m.apiKey, m.endpoint.baseUrl, m.endpoint.label]),
    ).toEqual([["local", "http://ollama:11434/v1", "Our Ollama"]]);
    expect(factory.runsOn("acme", profile("openai"))).toEqual({
      provider: "openai",
      label: "OpenAI",
      model: "small-model",
    });
    expect(factory.runsOn("acme", profile("custom")).label).toBe("Our Ollama");
    // The default provider is the admin's to choose, and the next call follows it.
    const session = factory.sessionModel("acme");
    vault.setDefaultProvider("acme", "openai");
    expect(session.name).toBe("small-model");
    expect(session.provider).toBe("openai");
    expect(factory.runsOn("acme", null, true)).toMatchObject({ provider: "openai" });
    // A session whose owner's profile names a provider runs there instead.
    expect(factory.sessionModel("acme", () => profile("custom")).name).toBe("open-model:8b");
    expect(factory.sessionModel("acme", () => profile("scripted")).name).toBe("small-model");
  });

  it("falls back, and says so once, when a profile names a provider the workspace has not connected", () => {
    const { vault, factory, lines, fallback } = build();
    vault.set("acme", ANT_KEY, { userId: "ana" });
    const member = factory.modelFor(profile("google", "some-model"), "acme");
    // A member model: as a workspace without a key runs it.
    expect(member.name).toBe(fallback.name);
    expect(member.provider).toBeUndefined();
    expect(member.name).toBe(fallback.name);
    expect(factory.runsOn("acme", profile("google"))).toMatchObject({ provider: "demo" });
    expect(lines.filter((l) => l.includes("agent:google"))).toEqual([
      "models: agent:google asks for Google Gemini, which workspace acme has not connected; it runs as if the workspace had no key",
    ]);
    // A session is the workspace's own work: its default, without the other provider's model id.
    const session = factory.sessionModel("acme", () => ({
      id: "agent:bo",
      provider: "openai",
      model: "small-model",
    }));
    expect(session.provider).toBe("anthropic");
    expect(session.name).not.toBe("small-model");
    expect(lines.filter((l) => l.includes("agent:bo"))).toHaveLength(1);
    // A provider connected without a default model runs nothing until one is picked.
    vault.set("acme", OAI_KEY, { userId: "ana" }, "openai");
    expect(factory.modelFor(profile("openai"), "acme").name).toBe(fallback.name);
    expect(factory.modelFor(profile("openai", "small-model"), "acme").name).toBe("small-model");
    expect(lines.filter((l) => l.includes("without a default model"))).toHaveLength(1);
  });

  it("calls no provider when offline, whichever were connected", () => {
    const { vault, factory, built, fallback } = build({ offline: true });
    vault.set("acme", ANT_KEY, { userId: "ana" });
    vault.set("acme", OAI_KEY, { userId: "ana", model: "small-model" }, "openai");
    vault.set("acme", "local", { userId: "ana", model: "m", baseUrl: "http://o/v1" }, "custom");
    expect(factory.usable("acme")).toEqual([]);
    expect(factory.keyed("acme")).toBe(false);
    for (const p of ["scripted", "claude", "openai", "google", "custom"] as const)
      expect(factory.modelFor(profile(p), "acme").name).toBe(fallback.name);
    expect(factory.sessionModel("acme").name).toBe(fallback.name);
    expect(factory.source("acme")).toBe("demo");
    expect(built).toHaveLength(0);
  });

  it("remembers a refusal on the provider that refused, and no other", async () => {
    const { vault, factory, built } = build();
    vault.set("acme", ANT_KEY, { userId: "ana" });
    vault.set("acme", OAI_KEY, { userId: "ana", model: "small-model" }, "openai");
    const openai = factory.modelFor(profile("openai"), "acme");
    await openai.complete(REQ);
    (built.at(-1) as Keyed).fail = new Refused("401");
    await expect(openai.complete(REQ)).rejects.toThrow(/key was refused by the provider/);
    expect(vault.describe("acme", "openai").status).toBe("refused");
    expect(vault.describe("acme", "anthropic").status).toBe("ok");
    (built.at(-1) as Keyed).fail = null;
    await openai.complete(REQ);
    expect(vault.describe("acme", "openai").status).toBe("ok");
  });
});

// ---- over HTTP, on a server of workspaces --------------------------------------------------

describe("the providers of a workspace, on a server of workspaces", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;
  let stub: StubProvider;
  const lines: string[] = [];
  const texts: string[] = [];

  beforeAll(async () => {
    stub = new StubProvider();
    await stub.start();
    root = mkdtempSync(join(tmpdir(), "henosis-providers-api-"));
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      keysSecret: SECRET,
      envKey: false,
      offline: () => false,
      log: (line) => lines.push(line),
      checkKey: async (key): Promise<KeyCheck> =>
        key === ANT_KEY
          ? { ok: true }
          : { ok: false, reason: "refused", message: "Anthropic did not accept this key." },
      listModels: async () => [{ id: "house-claude", name: "House" }],
      // OpenAI's address is the stub's; a made-up public name resolves outside, an inside one inside.
      providerBaseUrls: { openai: stub.url },
      resolveHost: async (host) => {
        if (host === "llm.example.com") return [{ address: "93.184.216.34", family: 4 }];
        if (host === "inside.example.com") return [{ address: "10.0.0.5", family: 4 }];
        if (host === "localhost") return [{ address: "127.0.0.1", family: 4 }];
        throw new Error("ENOTFOUND");
      },
      // Anthropic is a stub model; every other provider is the real adapter, against the stub.
      buildKeyed: (key, id, endpoint) =>
        endpoint.provider === "anthropic" || !endpoint.baseUrl
          ? new Keyed(id, key, endpoint)
          : new OpenAICompatModel({
              baseUrl: endpoint.baseUrl,
              apiKey: key,
              model: id,
              provider: endpoint.provider,
              label: endpoint.label,
            }),
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  });
  afterAll(async () => {
    await server.close();
    await stub.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const call = async (method: string, path: string, user: string | null, body?: unknown) => {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${base}${path}${user ? `${sep}user=${user}` : ""}`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    texts.push(text);
    return { status: res.status, text, body: (text ? JSON.parse(text) : null) as never };
  };
  const view = async (user: string) =>
    (await call("GET", `/api/workspaces/${org}/providers`, user)).body as ProvidersView;
  const row = (v: ProvidersView, provider: string) => {
    const found = v.providers.find((p) => p.provider === provider);
    if (!found) throw new Error(`no ${provider}`);
    return found;
  };
  let org = "";
  let projectId = "";

  it("lists every provider as not connected, and lets only an admin connect one", async () => {
    const made = (await call("POST", "/api/workspaces", "ana", { name: "Acme" })).body as {
      workspace: { id: string; teams: { projects: { id: string }[] }[] };
    };
    org = made.workspace.id;
    projectId = made.workspace.teams[0]?.projects[0]?.id ?? "";
    const invite = (await call("POST", `/api/workspaces/${org}/invites`, "ana", { role: "member" }))
      .body as { token: string };
    expect((await call("POST", `/api/invites/${invite.token}/accept?name=Bo`, "bo")).status).toBe(
      200,
    );

    const v = await view("ana");
    expect(v.providers.map((p) => [p.provider, p.label, p.connected, p.status])).toEqual([
      ["anthropic", "Anthropic", false, "none"],
      ["openai", "OpenAI", false, "none"],
      ["google", "Google Gemini", false, "none"],
      ["custom", "Custom endpoint", false, "none"],
    ]);
    expect(v).toMatchObject({
      defaultProvider: null,
      source: "demo",
      canManage: true,
      storage: true,
      offline: false,
      privateEndpoints: false,
    });
    expect(v.running.provider).toBe("demo");
    // A member reads, and may not write.
    expect((await view("bo")).canManage).toBe(false);
    for (const [method, path, body] of [
      ["PUT", `/api/workspaces/${org}/providers/openai`, { key: OAI_KEY }],
      ["PUT", `/api/workspaces/${org}/providers`, { default: "openai" }],
      ["DELETE", `/api/workspaces/${org}/providers/openai`, undefined],
      ["POST", `/api/workspaces/${org}/providers/openai/check`, undefined],
    ] as const)
      expect(`${method} ${(await call(method, path, "bo", body)).status}`).toBe(`${method} 403`);
    expect(
      (await call("PUT", `/api/workspaces/${org}/providers/mistral`, "ana", { key: OAI_KEY }))
        .status,
    ).toBe(404);
  });

  it("answers a person outside the workspace 404 on every route, as if it were not there", async () => {
    for (const [method, path, body] of [
      ["GET", `/api/workspaces/${org}/providers`, undefined],
      ["PUT", `/api/workspaces/${org}/providers`, { default: "openai" }],
      ["GET", `/api/workspaces/${org}/providers/openai`, undefined],
      ["PUT", `/api/workspaces/${org}/providers/openai`, { key: OAI_KEY }],
      ["DELETE", `/api/workspaces/${org}/providers/openai`, undefined],
      ["POST", `/api/workspaces/${org}/providers/openai/check`, undefined],
      ["GET", `/api/workspaces/${org}/providers/openai/models`, undefined],
      ["GET", "/api/workspaces/no-such-workspace/providers", undefined],
    ] as const) {
      const res = await call(method, path, "mallory", body);
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 404`);
      expect(res.text).toBe('{"error":"That workspace does not exist."}');
    }
    expect((await call("GET", `/api/workspaces/${org}/providers`, null)).status).toBe(401);
    expect(server.vault.connected(org)).toEqual([]);
  });

  it("connects OpenAI with a key the provider accepts, lists its models, and picks the default from them", async () => {
    const path = `/api/workspaces/${org}/providers/openai`;
    const refused = await call("PUT", path, "ana", { key: BAD_KEY });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      reason: "refused",
      error: "OpenAI did not accept this key.",
    });
    expect((await call("PUT", path, "ana", { key: "short" })).status).toBe(400);
    expect(
      (await call("PUT", path, "ana", { key: OAI_KEY, baseUrl: "https://llm.example.com" })).status,
    ).toBe(400);
    expect(server.vault.has(org, "openai")).toBe(false);

    const connected = await call("PUT", path, "ana", { key: OAI_KEY });
    expect(connected.status).toBe(200);
    const v = connected.body as ProvidersView;
    expect(row(v, "openai")).toMatchObject({
      connected: true,
      last4: "oai1",
      addedBy: "ana",
      status: "ok",
      model: "",
      needsModel: true,
      isDefault: true,
      defaultModel: null,
    });
    // Connected, but nothing runs on it until a model is picked: the provider names them.
    expect(v.source).toBe("demo");
    const models = (await call("GET", `${path}/models`, "ana")).body as {
      models: { id: string }[];
    };
    expect(models.models.map((m) => m.id)).toEqual(["small-model", "vendor/large-model"]);
    const unknown = await call("PUT", path, "ana", { model: "no-such-model" });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ reason: "model" });
    expect((await call("PUT", path, "ana", { model: "not a model id" })).status).toBe(400);
    const picked = (await call("PUT", path, "ana", { model: "vendor/large-model" }))
      .body as ProvidersView;
    expect(row(picked, "openai")).toMatchObject({ model: "vendor/large-model", needsModel: false });
    expect(picked).toMatchObject({ source: "workspace", defaultProvider: "openai" });
    expect(picked.running).toEqual({
      provider: "openai",
      label: "OpenAI",
      model: "vendor/large-model",
    });
    // The provider was asked with the key, at its models address, and never for a completion.
    expect(stub.seen.every((s) => s.method === "GET" && s.path === "/v1/models")).toBe(true);
    expect(stub.seen.some((s) => s.auth === `Bearer ${OAI_KEY}`)).toBe(true);
    // The workspace summary the rest of the app reads says the same.
    const ws = (await call("GET", `/api/workspaces/${org}`, "ana")).body as {
      workspace: { model: Record<string, unknown> };
    };
    expect(ws.workspace.model).toMatchObject({
      provider: "openai",
      connected: true,
      source: "workspace",
      running: "vendor/large-model",
    });
  });

  it("connects Anthropic beside it, and an admin chooses which is the default", async () => {
    const path = `/api/workspaces/${org}/providers/anthropic`;
    expect((await call("PUT", path, "ana", { key: OAI_KEY })).status).toBe(400);
    const v = (await call("PUT", path, "ana", { key: ANT_KEY, model: "house-claude" }))
      .body as ProvidersView;
    expect(row(v, "anthropic")).toMatchObject({
      connected: true,
      last4: "good",
      model: "house-claude",
    });
    // The default stays where it was: OpenAI was the workspace's only provider before.
    expect(v.defaultProvider).toBe("openai");
    const moved = (
      await call("PUT", `/api/workspaces/${org}/providers`, "ana", { default: "anthropic" })
    ).body as ProvidersView;
    expect(moved.defaultProvider).toBe("anthropic");
    expect(moved.running).toMatchObject({ provider: "anthropic", model: "house-claude" });
    const chosen = (
      await call("PUT", `/api/workspaces/${org}/providers`, "ana", { default: "openai" })
    ).body as ProvidersView;
    expect(chosen.defaultProvider).toBe("openai");
    expect(row(chosen, "openai").isDefault).toBe(true);
    expect(row(chosen, "anthropic").isDefault).toBe(false);
    expect(
      (await call("PUT", `/api/workspaces/${org}/providers`, "ana", { default: "google" })).status,
    ).toBe(404);
    expect(
      (await call("PUT", `/api/workspaces/${org}/providers`, "ana", { default: "nope" })).status,
    ).toBe(400);
  });

  it("tells a member which providers are connected and their models, never which key", async () => {
    const v = await view("bo");
    expect(row(v, "openai")).toMatchObject({
      connected: true,
      model: "vendor/large-model",
      last4: null,
      addedBy: null,
      addedByName: null,
      addedAt: null,
      baseUrl: null,
    });
    const models = await call("GET", `/api/workspaces/${org}/providers/openai/models`, "bo");
    expect((models.body as { models: unknown[] }).models).toHaveLength(2);
    expect(
      (await call("GET", `/api/workspaces/${org}/providers/anthropic/models`, "bo")).body,
    ).toEqual({
      models: [{ id: "house-claude", name: "House" }],
    });
  });

  it("refuses a custom endpoint that is not https on the public internet, and keeps nothing of it", async () => {
    const path = `/api/workspaces/${org}/providers/custom`;
    for (const baseUrl of [
      "http://llm.example.com/v1",
      "https://localhost:11434/v1",
      "https://127.0.0.1/v1",
      "https://169.254.169.254/v1",
      "https://[::1]/v1",
      "https://inside.example.com/v1",
      "https://nowhere.example.com/v1",
      "https://user:pw@llm.example.com/v1",
    ]) {
      const res = await call("PUT", path, "ana", { key: "token", baseUrl, name: "Ours" });
      expect(`${baseUrl} ${res.status}`).toBe(`${baseUrl} 400`);
      expect(res.body).toMatchObject({ reason: "endpoint" });
    }
    // Without an address there is nothing to call.
    expect((await call("PUT", path, "ana", { key: "token" })).status).toBe(400);
    expect(server.vault.has(org, "custom")).toBe(false);
    expect((await view("ana")).privateEndpoints).toBe(false);
  });

  it("seats an Anthropic member and an OpenAI member in one council, answering the same rounds", async () => {
    // Bo's agent runs on OpenAI with the workspace's default model there; Ana's on Anthropic.
    expect((await call("PUT", "/api/agents", "bo", { agent: { provider: "openai" } })).status).toBe(
      200,
    );
    expect(
      (await call("PUT", "/api/agents", "ana", { agent: { provider: "claude" } })).status,
    ).toBe(200);
    const info = (await call("GET", "/api/agents", "bo")).body as {
      providers: Record<string, boolean>;
      workspaces: {
        orgId: string;
        default: string;
        providers: { provider: string; label: string; model: string }[];
      }[];
    };
    expect(info.providers).toMatchObject({
      claude: true,
      openai: true,
      google: false,
      custom: false,
    });
    expect(info.workspaces).toEqual([
      {
        orgId: org,
        name: "Acme",
        default: "openai",
        providers: [
          { provider: "claude", key: "anthropic", label: "Anthropic", model: "house-claude" },
          { provider: "openai", key: "openai", label: "OpenAI", model: "vendor/large-model" },
        ],
      },
    ]);
    const chat = server.chat(org).chat;
    const group = chat.createGroup("ana", {
      name: "pricing",
      members: [{ kind: "human", userId: "bo" }],
    });
    const before = stub.seen.length;
    const members = [
      { kind: "agent", userId: "ana", profileId: "agent:ana", name: "Ana's agent" },
      { kind: "agent", userId: "bo", profileId: "agent:bo", name: "Bo's agent" },
    ] as const;
    const council = chat.convene("ana", group.id, {
      task: "Should the invoice show tax per line?",
      members: [...members],
      rounds: ["individual", "discussion"],
      discussionRounds: 1,
    });
    const deadline = Date.now() + 10_000;
    while (chat.council(council.id).status !== "concluded" && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 25));
    const done = chat.council(council.id);
    expect(done.status).toBe("concluded");
    // Two rounds, both members in each, each on its own provider and model.
    expect(
      done.rounds.map((r) => r.said.map((s) => [s.member.profileId, s.provider, s.model]).sort()),
    ).toEqual([
      [
        ["agent:ana", "anthropic", "house-claude"],
        ["agent:bo", "openai", "vendor/large-model"],
      ],
      [
        ["agent:ana", "anthropic", "house-claude"],
        ["agent:bo", "openai", "vendor/large-model"],
      ],
    ]);
    const bo = done.rounds[1]?.said.find((s) => s.member.profileId === "agent:bo");
    expect(bo).toMatchObject({ stance: "agree", usage: { input: 100, output: 10 } });
    expect(bo?.text).toContain("From vendor/large-model");
    // OpenAI's two answers went over the wire to the stub, with the workspace's key.
    const sent = stub.seen.slice(before);
    expect(sent.map((s) => [s.method, s.path, s.model, s.auth])).toEqual([
      ["POST", "/v1/chat/completions", "vendor/large-model", `Bearer ${OAI_KEY}`],
      ["POST", "/v1/chat/completions", "vendor/large-model", `Bearer ${OAI_KEY}`],
    ]);
    // The convene sheet is told what each member runs on.
    const directory = (await call("GET", `/api/chat/${org}/directory`, "ana")).body as {
      models: { profileId: string; runs: { provider: string; label: string; model: string } }[];
    };
    expect(directory.models.map((m) => [m.profileId, m.runs.label, m.runs.model]).sort()).toEqual([
      ["agent:ana", "Anthropic", "house-claude"],
      ["agent:bo", "OpenAI", "vendor/large-model"],
    ]);
    // Spend reads by provider and by person within it.
    const usage = (await call("GET", `/api/usage?org=${org}`, "ana")).body as UsageReport;
    expect(
      usage.byProvider.map((p) => [p.provider, p.calls, p.models.map((m) => m.model)]),
    ).toEqual([
      ["openai", 2, ["vendor/large-model"]],
      ["anthropic", 2, ["house-claude"]],
    ]);
    expect(usage.byProvider[0]?.users).toEqual([
      { userId: "bo", name: "Bo", usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 } },
    ]);
    expect(usage.byUser.find((u) => u.userId === "bo")?.providers).toEqual([
      { provider: "openai", usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 } },
    ]);
  });

  it("runs a session on the workspace default, or on what its owner's profile names", async () => {
    const run = async (sessionId: string, ownerId: string) => {
      const host = server.project(projectId).session(sessionId, { title: sessionId, ownerId });
      host.session.join(MAIN_BRANCH, { id: ownerId, kind: "human", name: ownerId }, "owner");
      host.session.directive(MAIN_BRANCH, ownerId, {
        text: "Say when ready",
        mode: "steer",
        scope: "goal",
      });
      await host.drive();
      return host.session
        .events(MAIN_BRANCH)
        .flatMap((e) => (e.kind === "agent.model.completed" ? [e.payload] : []));
    };
    // Ana's profile names Anthropic; the workspace default is OpenAI.
    const ana = await run("prov-ana", "ana");
    expect(ana.map((p) => [p.provider, p.model])).toEqual([["anthropic", "house-claude"]]);
    // Cy names nothing: the workspace default, over the wire to the stub.
    const invite = (await call("POST", `/api/workspaces/${org}/invites`, "ana", { role: "member" }))
      .body as { token: string };
    await call("POST", `/api/invites/${invite.token}/accept?name=Cy`, "cy");
    const before = stub.seen.length;
    const cy = await run("prov-cy", "cy");
    expect(cy.map((p) => [p.provider, p.model, p.text, p.usage?.input])).toEqual([
      ["openai", "vendor/large-model", "All set.\nDONE", 100],
    ]);
    expect(stub.seen.slice(before).map((s) => s.path)).toEqual(["/v1/chat/completions"]);
    const usage = (await call("GET", `/api/usage?org=${org}&owner=cy`, "ana")).body as UsageReport;
    expect(usage.byProvider.map((p) => [p.provider, p.calls])).toEqual([["openai", 1]]);
    expect(usage.totals).toEqual(usage.byProvider[0]?.usage);
  });

  it("says once when a profile names a provider that is not connected, and runs it as the demo", async () => {
    await call("PUT", "/api/agents", "cy", { agent: { provider: "google", model: "some-model" } });
    const directory = (await call("GET", `/api/chat/${org}/directory`, "ana")).body as {
      models: { profileId: string; runs: { provider: string; label: string } }[];
    };
    expect(directory.models.find((m) => m.profileId === "agent:cy")?.runs).toMatchObject({
      provider: "demo",
      label: "Demo model",
    });
    await call("GET", `/api/chat/${org}/directory`, "ana");
    expect(lines.filter((l) => l.includes("agent:cy asks for Google Gemini"))).toHaveLength(1);
  });

  it("checks a key again, remembers a refusal, and disconnects one provider without the other", async () => {
    const path = `/api/workspaces/${org}/providers/openai`;
    stub.accepts.clear();
    const checked = await call("POST", `${path}/check`, "ana");
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({
      reason: "refused",
      error: "OpenAI did not accept this key.",
    });
    expect(row(checked.body as ProvidersView, "openai").status).toBe("refused");
    expect(row(checked.body as ProvidersView, "anthropic").status).toBe("ok");
    stub.accepts.add(OAI_KEY);
    expect(
      row((await call("POST", `${path}/check`, "ana")).body as ProvidersView, "openai").status,
    ).toBe("ok");
    // The provider's own words about a refused key (which quote it) never reach an answer.
    const gone = (await call("DELETE", path, "ana")).body as ProvidersView;
    expect(row(gone, "openai")).toMatchObject({ connected: false, status: "none", last4: null });
    expect(gone.defaultProvider).toBe("anthropic");
    expect(gone.running).toMatchObject({ provider: "anthropic", model: "house-claude" });
    expect((await call("POST", `${path}/check`, "ana")).status).toBe(404);
    expect((await call("GET", `${path}/models`, "ana")).body).toEqual({ models: [] });
  });

  it("never answers a key, whole or in part, on any route", () => {
    const all = texts.join("\n");
    for (const key of [ANT_KEY, OAI_KEY, BAD_KEY]) {
      expect(all).not.toContain(key);
      expect(all).not.toContain(key.slice(0, 16));
    }
    const kept = readFileSync(join(root, `${KEYS_DOC}.json`), "utf8");
    expect(kept).not.toContain(ANT_KEY);
    expect(kept).not.toContain(OAI_KEY);
  });
});

// ---- a one-organisation server reaches its own endpoint ------------------------------------

describe("a custom endpoint on a one-organisation server", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;
  let stub: StubProvider;
  let offline = false;

  beforeAll(async () => {
    stub = new StubProvider();
    stub.accepts = new Set(["ollama"]);
    stub.models = ["open-model:8b", "coder-model:7b"];
    await stub.start();
    root = mkdtempSync(join(tmpdir(), "henosis-providers-own-"));
    writeFileSync(
      join(root, "users.json"),
      JSON.stringify({
        users: [{ id: "ada", name: "Ada", orgs: [{ orgId: "default", role: "admin" }] }],
      }),
    );
    server = new HenosisServer({
      root,
      model: new ScriptedModel(),
      tools: defaultTools(),
      keysSecret: SECRET,
      envKey: false,
      offline: () => offline,
    });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  });
  afterAll(async () => {
    await server.close();
    await stub.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}?user=ada`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    return { status: res.status, body: (await res.json()) as never };
  };
  const path = "/api/workspaces/default/providers/custom";

  it("connects an http endpoint on this machine, lists its models and runs a session on one", async () => {
    const first = (await call("GET", "/api/workspaces/default/providers")).body as ProvidersView;
    expect(first).toMatchObject({ privateEndpoints: true, canManage: true });
    const refused = await call("PUT", path, {
      key: "wrong",
      baseUrl: stub.url,
      name: "Our Ollama",
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      reason: "refused",
      error: "Our Ollama did not accept this key.",
    });
    const v = (
      await call("PUT", path, { key: "ollama", baseUrl: `${stub.url}/`, name: "Our Ollama" })
    ).body as ProvidersView;
    const custom = v.providers.find((p) => p.provider === "custom");
    expect(custom).toMatchObject({
      connected: true,
      label: "Our Ollama",
      baseUrl: stub.url,
      needsModel: true,
      isDefault: true,
    });
    expect(
      ((await call("GET", `${path}/models`)).body as { models: { id: string }[] }).models,
    ).toEqual([
      { id: "open-model:8b", name: "open-model:8b" },
      { id: "coder-model:7b", name: "coder-model:7b" },
    ]);
    const picked = (await call("PUT", path, { model: "open-model:8b" })).body as ProvidersView;
    expect(picked.running).toEqual({
      provider: "custom",
      label: "Our Ollama",
      model: "open-model:8b",
    });
    const host = server.project("default").session("own-endpoint", { title: "t", ownerId: "ada" });
    host.session.join(MAIN_BRANCH, { id: "ada", kind: "human", name: "Ada" }, "owner");
    host.session.directive(MAIN_BRANCH, "ada", {
      text: "Say when ready",
      mode: "steer",
      scope: "goal",
    });
    await host.drive();
    const completed = host.session
      .events(MAIN_BRANCH)
      .flatMap((e) => (e.kind === "agent.model.completed" ? [e.payload] : []));
    expect(completed.map((p) => [p.provider, p.model, p.text])).toEqual([
      ["custom", "open-model:8b", "All set.\nDONE"],
    ]);
    expect(stub.seen.at(-1)).toMatchObject({ path: "/v1/chat/completions", auth: "Bearer ollama" });
  });

  it("does not follow the endpoint's redirect, at a check or at a call", async () => {
    expect(server.vault.has("default", "custom")).toBe(true);
    const elsewhere = new StubProvider();
    elsewhere.accepts = new Set(["ollama"]);
    await elsewhere.start();
    try {
      stub.redirectTo = `${elsewhere.url}/models`;
      const checked = await call("POST", `${path}/check`);
      expect(checked.body).toMatchObject({ reason: "unreachable" });
      expect((checked.body as { error: string }).error).toContain(
        "redirect, which is not followed",
      );
      expect(elsewhere.seen).toHaveLength(0);
    } finally {
      stub.redirectTo = null;
      await elsewhere.stop();
    }
  });

  it("keeps a key unchecked and calls nobody while provider calls are switched off", async () => {
    offline = true;
    try {
      const before = stub.seen.length;
      const v = (await call("PUT", "/api/workspaces/default/providers/openai", { key: OAI_KEY }))
        .body as ProvidersView;
      expect(v.offline).toBe(true);
      expect(v.providers.find((p) => p.provider === "openai")).toMatchObject({
        connected: true,
        status: "ok",
      });
      expect(v.source).toBe("demo");
      expect(v.running.provider).toBe("demo");
      expect((await call("GET", `${path}/models`)).body).toEqual({ models: [] });
      expect((await call("POST", `${path}/check`)).status).toBe(200);
      expect(stub.seen.length).toBe(before);
    } finally {
      offline = false;
    }
  });
});
