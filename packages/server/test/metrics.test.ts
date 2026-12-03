/**
 * Metrics and request ids (metrics.ts): who may read `GET /api/metrics` on each kind of
 * server, what it says, and that every response and every log line of a request carry its id.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isMetricsToken, Metrics, routeClass } from "../src/metrics.js";
import { HenosisServer } from "../src/server.js";
import { type Harness, harness } from "./harness.js";

const TOKEN = "scrape-me-0123456789abcdef";

/** One sample's value by its full name and labels, or null when the text has no such line. */
function sample(text: string, line: string): number | null {
  const found = text.split("\n").find((l) => l.startsWith(`${line} `));
  return found ? Number(found.slice(line.length + 1)) : null;
}

describe("the small parts", () => {
  it("classes a route by the word after /api/, from a fixed list", () => {
    expect(routeClass("/api/projects/acme-main/sessions/s1/work")).toBe("projects");
    expect(routeClass("/api/governance/acme/audit")).toBe("governance");
    expect(routeClass("/api/metrics")).toBe("metrics");
    expect(routeClass("/health")).toBe("health");
    // What is not on the list is one class, so a stranger's paths make no labels.
    expect(routeClass("/api/acme-secret-thing/1")).toBe("other");
    expect(routeClass("/wp-admin")).toBe("other");
  });

  it("takes the operator's token and nothing like it", () => {
    expect(isMetricsToken(TOKEN, TOKEN)).toBe(true);
    expect(isMetricsToken(`${TOKEN}x`, TOKEN)).toBe(false);
    expect(isMetricsToken(TOKEN.slice(0, -1), TOKEN)).toBe(false);
    expect(isMetricsToken(null, TOKEN)).toBe(false);
    expect(isMetricsToken("", "")).toBe(false);
    expect(isMetricsToken(TOKEN, null)).toBe(false);
  });

  it("renders counters and gauges as Prometheus text", () => {
    const m = new Metrics();
    m.event("session");
    m.event("session");
    m.model("anthropic", { input: 100, output: 20, cacheRead: 5, cacheWrite: 0 });
    const text = m.render({
      openSockets: 3,
      hostedSessions: 2,
      openProjects: 1,
      storeWaiting: 4,
      databaseAway: true,
    });
    m.close();
    expect(text).toContain("# TYPE henosis_open_sockets gauge");
    expect(sample(text, "henosis_open_sockets")).toBe(3);
    expect(sample(text, "henosis_hosted_sessions")).toBe(2);
    expect(sample(text, "henosis_store_queue_depth")).toBe(4);
    expect(sample(text, "henosis_database_away")).toBe(1);
    expect(sample(text, 'henosis_events_appended_total{log="session"}')).toBe(2);
    expect(sample(text, 'henosis_model_calls_total{provider="anthropic"}')).toBe(1);
    expect(sample(text, 'henosis_model_tokens_total{provider="anthropic",direction="input"}')).toBe(
      100,
    );
    expect(
      sample(text, 'henosis_model_tokens_total{provider="anthropic",direction="output"}'),
    ).toBe(20);
    expect(sample(text, "process_resident_memory_bytes")).toBeGreaterThan(1_000_000);
    expect(text.endsWith("\n")).toBe(true);
  });
});

describe("on a server of workspaces", () => {
  let h: Harness;
  const lines: string[] = [];

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), { metricsToken: TOKEN, log: (l) => lines.push(l) });
    await h.workspace("Acme", "ana", ["bo"]);
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers the operator's token alone: to a workspace's admin the route does not exist", async () => {
    // An admin of a workspace is no operator of the server: the numbers are of every workspace.
    for (const user of ["ana", "bo", "zed"]) {
      const res = await h.call("GET", "/api/metrics", user);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain("henosis_");
    }
    expect((await h.call("GET", "/api/metrics", null)).status).toBe(401);
    const wrong = await fetch(`${h.base}/api/metrics`, {
      headers: { authorization: "Bearer not-the-token" },
    });
    expect(wrong.status).toBe(401);
    const res = await fetch(`${h.base}/api/metrics`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain; version=0.0.4");
    const text = await res.text();
    // Nothing in it names a workspace, a person or a path.
    expect(text).not.toMatch(/acme|ana\b|bo\b/);
    expect(sample(text, "henosis_database_away")).toBe(0);
    expect(sample(text, "henosis_store_queue_depth")).toBe(0);
  });

  it("counts requests by route class, sessions, events and model calls", async () => {
    const s = await h.join("ana", "Ana", "acme-main", "plan", "Plan");
    s.send({ type: "directive", input: { text: "say hello", mode: "steer" } });
    await s.waitKind("agent.turn.ended");
    await h.call("GET", "/api/workspaces", "ana");
    await h.call("GET", "/api/governance/acme/spend", "bo");
    const text = await (
      await fetch(`${h.base}/api/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(sample(text, "henosis_open_sockets")).toBeGreaterThanOrEqual(1);
    expect(sample(text, "henosis_hosted_sessions")).toBe(1);
    expect(sample(text, 'henosis_events_appended_total{log="session"}')).toBeGreaterThan(3);
    expect(sample(text, 'henosis_model_calls_total{provider="demo"}')).toBeGreaterThanOrEqual(1);
    expect(
      sample(text, 'henosis_http_requests_total{class="workspaces",method="GET",status="200"}'),
    ).toBeGreaterThanOrEqual(1);
    expect(
      sample(text, 'henosis_http_requests_total{class="workspaces",method="POST",status="201"}'),
    ).toBeGreaterThanOrEqual(1);
    expect(
      sample(text, 'henosis_http_requests_total{class="metrics",method="GET",status="404"}'),
    ).toBe(3);
    // Every request is in the +Inf bucket of its class, and the buckets only grow.
    const count = sample(text, 'henosis_http_request_duration_seconds_count{class="governance"}');
    expect(count).toBeGreaterThanOrEqual(1);
    expect(
      sample(text, 'henosis_http_request_duration_seconds_bucket{class="governance",le="+Inf"}'),
    ).toBe(count);
    expect(
      sample(text, 'henosis_http_request_duration_seconds_bucket{class="governance",le="10"}'),
    ).toBeLessThanOrEqual(count as number);
  });

  it("puts a request id on every response and on every log line of that request", async () => {
    const res = await fetch(`${h.base}/api/workspaces?user=ana`);
    const id = res.headers.get("x-request-id") as string;
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    // Another request has another id; a refusal has one too, and so has a route that is not there.
    const other = await fetch(`${h.base}/api/workspaces?user=ana`);
    expect(other.headers.get("x-request-id")).not.toBe(id);
    expect((await fetch(`${h.base}/api/me`)).headers.get("x-request-id")).toMatch(/^[0-9a-f]{16}$/);
    expect(
      (await fetch(`${h.base}/api/nothing?user=ana`)).headers.get("x-request-id"),
    ).toBeTruthy();
    // A caller's own id is kept when it is plainly an id, so a trace runs through; anything
    // else is replaced, never echoed.
    const traced = await fetch(`${h.base}/api/workspaces?user=ana`, {
      headers: { "x-request-id": "trace-0000-1111-2222" },
    });
    expect(traced.headers.get("x-request-id")).toBe("trace-0000-1111-2222");
    const odd = await fetch(`${h.base}/api/workspaces?user=ana`, {
      headers: { "x-request-id": "<script>alert(1)</script>" },
    });
    expect(odd.headers.get("x-request-id")).toMatch(/^[0-9a-f]{16}$/);
    // A request that makes the server write a line: the line ends with that request's id.
    lines.length = 0;
    const made = await fetch(`${h.base}/api/workspaces?user=cy`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": "trace-make-workspace-1" },
      body: JSON.stringify({ name: "Cyan" }),
    });
    expect(made.status).toBe(201);
    expect(lines).toContain("workspaces: cy made cyan req=trace-make-workspace-1");
  });
});

describe("on a one-organisation server", () => {
  let root: string;
  let server: HenosisServer;
  let base = "";

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-metrics-"));
    writeFileSync(
      join(root, "users.json"),
      JSON.stringify({
        users: [
          { id: "root", name: "Root", orgs: [{ orgId: "default", role: "admin" }] },
          { id: "lee", name: "Lee", teams: [{ teamId: "default", role: "lead" }] },
        ],
      }),
    );
    server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  });
  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("is read by an admin of the organisation and by nobody else", async () => {
    const admin = await fetch(`${base}/api/metrics?user=root`);
    expect(admin.status).toBe(200);
    expect(await admin.text()).toContain("henosis_open_sockets");
    // A lead is not an admin; a person the server does not know is nobody; no name, no answer.
    expect((await fetch(`${base}/api/metrics?user=lee`)).status).toBe(404);
    expect((await fetch(`${base}/api/metrics?user=stranger`)).status).toBe(404);
    expect((await fetch(`${base}/api/metrics`)).status).toBe(404);
  });
});
