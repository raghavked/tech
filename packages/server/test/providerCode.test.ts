/**
 * Code at the provider on the server (src/network.ts, src/networkApi.ts; the feature is
 * packages/runner/src/providerCode.ts). The provider is a stand-in for the Messages API that
 * this file starts on 127.0.0.1 and the real Claude adapter speaks to. No test here reaches a
 * real provider, and no code is run anywhere.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageReport } from "@henosis/protocol";
import { claudeModelFor, defaultTools, PROVIDER_CODE_TOOL, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditRow } from "../src/audit.js";
import { POLICY_DOC } from "../src/network.js";
import type { NetworkView } from "../src/networkApi.js";
import { HenosisServer } from "../src/server.js";
import { type Harness, harness, type Socket } from "./harness.js";

const KEY = "sk-ant-api03-STANDINSTANDINSTANDINSTANDIN-code";
type Json = Record<string, unknown>;

/** A stand-in for the Messages API: it "runs" code when the request offers the tool. */
class StandInProvider {
  readonly seen: { headers: IncomingMessage["headers"]; body: Json }[] = [];
  private server: Server | null = null;
  url = "";

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => {
        raw += c.toString("utf8");
      });
      req.on("end", () => {
        const body = raw ? (JSON.parse(raw) as Json) : {};
        this.seen.push({ headers: req.headers, body });
        const offered = JSON.stringify(body.tools ?? []).includes("code_execution_20260521");
        const content: Json[] = offered
          ? [
              {
                type: "server_tool_use",
                id: `srvtoolu_${this.seen.length}`,
                name: "bash_code_execution",
                input: { command: "python3 -c 'print(6*7)'" },
              },
              {
                type: "bash_code_execution_tool_result",
                tool_use_id: `srvtoolu_${this.seen.length}`,
                content: {
                  type: "bash_code_execution_result",
                  stdout: "42",
                  stderr: "",
                  return_code: 0,
                  content: [],
                },
              },
              { type: "text", text: "The code printed 42.\nDONE" },
            ]
          : [{ type: "text", text: "I have no way to run code here.\nDONE" }];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `msg_${this.seen.length}`,
            type: "message",
            role: "assistant",
            model: "stand-in-model",
            content,
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: 200,
              output_tokens: 40,
              ...(offered ? { server_tool_use: { code_execution_requests: 1 } } : {}),
            },
          }),
        );
      });
    });
    await new Promise<void>((done) => (this.server as Server).listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${((this.server as Server).address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((done) => (this.server as Server).close(() => done()));
  }
}

const N = (org: string) => `/api/workspaces/${org}/network`;
const view = async (h: Harness, org: string, user: string) =>
  ((await h.call("GET", N(org), user)).body as { network: NetworkView }).network;
const say = (s: Socket, text: string) =>
  s.send({ type: "directive", input: { text, mode: "steer" } });
const turnEnded = (s: Socket, n: number) =>
  s.wait(() => {
    const ended = s.events().filter((e) => e.kind === "agent.turn.ended");
    return ended.length >= n ? ended[n - 1] : null;
  }, 8000);
const codeCalls = (s: Socket) =>
  s
    .events()
    .filter(
      (e) =>
        e.kind === "agent.tool.requested" &&
        (e.payload.call as { name: string }).name === PROVIDER_CODE_TOOL,
    );

describe("code at the provider on a server of workspaces", () => {
  const provider = new StandInProvider();
  let h: Harness;

  beforeAll(async () => {
    await provider.start();
    h = await harness(claudeModelFor(KEY, "stand-in-model", provider.url));
    await h.workspace("Acme", "ana", ["bo"]);
    await h.workspace("Zeta", "zed");
  });
  afterAll(async () => {
    await h.close();
    await provider.stop();
  });

  it("is off in every workspace until an admin turns it on, and the agent is offered nothing", async () => {
    expect(await view(h, "acme", "ana")).toMatchObject({
      providerCode: false,
      providerCodeAvailable: true,
      strict: true,
    });
    // This server gives its agents no shell either.
    expect(h.server.tools.specs().map((t) => t.name)).not.toContain("shell.run");
    const s = await h.join("ana", "Ana", "acme-main", "before");
    say(s, "Work out six times seven");
    expect(await turnEnded(s, 1)).toMatchObject({ payload: { reason: "done" } });
    expect(JSON.stringify(provider.seen.at(-1)?.body.tools ?? [])).not.toContain("code_execution");
    expect(codeCalls(s)).toEqual([]);
  });

  it("a member cannot turn it on, a person outside sees no workspace, and nobody unsigned is answered", async () => {
    const asMember = await h.call("PUT", N("acme"), "bo", { providerCode: true });
    expect(asMember.status).toBe(403);
    expect(asMember.text).toContain("Only an admin");
    expect((await view(h, "acme", "ana")).providerCode).toBe(false);
    // A member reads the setting and cannot manage it.
    expect(await view(h, "acme", "bo")).toMatchObject({ providerCode: false, canManage: false });
    expect((await h.call("GET", N("acme"), "zed")).status).toBe(404);
    expect((await h.call("PUT", N("acme"), "zed", { providerCode: true })).status).toBe(404);
    expect((await h.call("GET", N("acme"), null)).status).toBe(401);
    expect((await h.call("PUT", N("acme"), null, { providerCode: true })).status).toBe(401);
    expect((await h.call("PUT", N("acme"), "ana", { providerCode: "yes" })).status).toBe(400);
    expect((await view(h, "acme", "ana")).providerCode).toBe(false);
  });

  it("an admin turns it on: the act is audited, the code and its output are in the log, and the spend counts it", async () => {
    const on = await h.call("PUT", N("acme"), "ana", { providerCode: true });
    expect(on.status).toBe(200);
    expect((on.body as { network: NetworkView }).network.providerCode).toBe(true);
    // Kept in the store's policy document, beside the fields other modules own.
    expect(h.server.store.readDoc(POLICY_DOC)).toMatchObject({ providerCode: { acme: true } });

    const s = await h.join("ana", "Ana", "acme-main", "after");
    say(s, "Work out six times seven");
    expect(await turnEnded(s, 1)).toMatchObject({ payload: { reason: "done" } });
    expect(provider.seen.at(-1)?.body.tools).toEqual(
      expect.arrayContaining([{ type: "code_execution_20260521", name: "code_execution" }]),
    );
    const [asked] = codeCalls(s);
    const askedId = (asked?.payload.call as { id: string } | undefined)?.id;
    expect(asked?.payload.call).toMatchObject({
      name: PROVIDER_CODE_TOOL,
      risk: "exec",
      args: { provider: "anthropic", code: "python3 -c 'print(6*7)'" },
    });
    const answered = s
      .events()
      .find(
        (e) =>
          e.kind === "agent.tool.completed" &&
          (e.payload.result as { callId: string }).callId === askedId,
      );
    expect(answered?.payload.result).toMatchObject({
      ok: true,
      output: "42",
      untrusted: ["code run at Anthropic"],
    });

    // The audit trail: the admin's act, and the run with the command it ran and where.
    const rows = (
      (await h.call("GET", "/api/governance/acme/audit", "ana")).body as { rows: AuditRow[] }
    ).rows;
    const act = rows.find((r) => r.kind === "admin" && r.outcome === "provider code set");
    expect(act).toBeTruthy();
    expect(JSON.stringify(act)).toContain("may run code in the model provider's own sandbox");
    const run = rows.find((r) => r.kind === "turn" && r.sessionId === "after");
    expect(run?.changed.commands).toEqual(["at Anthropic: python3 -c 'print(6*7)'"]);
    expect(run?.counts.commands).toBe(1);

    // Spend: the tokens of the call, and the provider's own count of what it ran.
    const usage = (await h.call("GET", "/api/usage?org=acme", "ana")).body as UsageReport;
    expect(usage.totals.codeRuns).toBe(1);
    expect(usage.totals.input).toBeGreaterThanOrEqual(400);
  });

  it("another workspace sees nothing of it and its agents are offered nothing", async () => {
    expect((await view(h, "zeta", "zed")).providerCode).toBe(false);
    const rows = (
      (await h.call("GET", "/api/governance/zeta/audit", "zed")).body as { rows: AuditRow[] }
    ).rows;
    expect(rows.some((r) => r.outcome === "provider code set")).toBe(false);
    const s = await h.join("zed", "Zed", "zeta-main", "theirs");
    say(s, "Work out six times seven");
    expect(await turnEnded(s, 1)).toMatchObject({ payload: { reason: "done" } });
    expect(JSON.stringify(provider.seen.at(-1)?.body.tools ?? [])).not.toContain("code_execution");
    expect(codeCalls(s)).toEqual([]);
    // Acme's session is no session at all to a person of Zeta.
    const outside = await h.join("zed", "Zed", "acme-main", "after");
    expect(outside.errors().length).toBeGreaterThan(0);
    expect(codeCalls(outside)).toEqual([]);
    const usage = (await h.call("GET", "/api/usage?org=zeta", "zed")).body as UsageReport;
    expect(usage.totals.codeRuns).toBeUndefined();
  });

  it("an admin turns it off again and the next call is offered nothing", async () => {
    expect((await h.call("PUT", N("acme"), "ana", { providerCode: false })).status).toBe(200);
    const s = await h.join("ana", "Ana", "acme-main", "off-again");
    say(s, "Work out six times seven");
    expect(await turnEnded(s, 1)).toMatchObject({ payload: { reason: "done" } });
    expect(JSON.stringify(provider.seen.at(-1)?.body.tools ?? [])).not.toContain("code_execution");
    expect(codeCalls(s)).toEqual([]);
  });
});

describe("code at the provider on a server one organisation runs for itself", () => {
  let root: string;
  let server: HenosisServer;
  let base = "";

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-code-own-"));
    writeFileSync(
      join(root, "users.json"),
      JSON.stringify({
        users: [{ id: "ada", name: "Ada", orgs: [{ orgId: "default", role: "admin" }] }],
      }),
    );
    server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  });
  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("leaves the shell where it was, with the setting off and with it on", async () => {
    const names = () => server.tools.specs().map((t) => t.name);
    const shell = () => server.tools.get("shell.run");
    expect(names()).toContain("shell.run");
    expect(shell()?.host).toBe(true);
    expect(shell()?.spec.risk).toBe("exec");
    const put = await fetch(`${base}/api/workspaces/default/network?user=ada`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerCode: true }),
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { network: NetworkView }).network.providerCode).toBe(true);
    expect(names()).toContain("shell.run");
    expect(shell()?.host).toBe(true);
    expect(shell()?.spec.risk).toBe("exec");
  });
});
