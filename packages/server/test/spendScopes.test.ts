/**
 * Spend limits per team and per project, the estimated cost beside tokens, and what a
 * workspace with no limit is told (governance.ts, prices.ts). Acme has two teams: General
 * (project Main) and Payments (project API), each with members; Zed is in another workspace.
 */
import type { ModelRequest } from "@henosis/runner";
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizeSpend, type SpendView, spendUnset, usdText } from "../src/governance.js";
import type { Notification } from "../src/notify.js";
import { PRICES, PriceTable, parsePrices } from "../src/prices.js";
import { type Harness, harness } from "./harness.js";

const KEY = "sk-ant-api03-ACMEACMEACMEACMEACMEACMEACMEACME-acme";
const G = (rest = "") => `/api/governance/acme${rest}`;
/** One call: 1,000 tokens in and 200 out. */
const USAGE = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 };

describe("the price table", () => {
  it("prices a model and its dated snapshots, and says nothing of one it does not know", () => {
    const table = new PriceTable();
    // A dated snapshot is priced as its model.
    expect(table.find("anthropic", "claude-haiku-4-5-20251001")?.model).toBe("claude-haiku-4-5");
    expect(table.find("anthropic", "claude-opus-5-5")?.input).toBe(4);
    expect(table.find("anthropic", "claude-opus-5")?.input).toBe(5);
    // A gateway's `vendor/model` is the model.
    expect(table.find("openai", "openai/gpt-4o-mini")?.model).toBe("gpt-4o-mini");
    expect(table.find("openai", "claude-haiku-4-5")).toBeNull();
    // A model whose name only begins like a priced one is another model at another price: a
    // tier above, a later version. It has no price until it has a row of its own.
    expect(table.find("openai", "gpt-5-pro")?.input).toBe(15);
    expect(table.find("openai", "gpt-5-2025-08-07")?.model).toBe("gpt-5");
    expect(table.find("openai", "gpt-5-turbo-next")).toBeNull();
    expect(table.find("openai", "gpt-5.9")).toBeNull();
    expect(table.find("anthropic", "claude-opus-5-9")).toBeNull();
    expect(table.find("google", "gemini-4-carbon")?.output).toBe(20);
    expect(table.find("google", "gemini-4-carbon-ultra")).toBeNull();
    expect(table.find("custom", "llama3:8b")).toBeNull();
    expect(table.find("demo", "scripted")).toBeNull();
    expect(table.cost("anthropic", "claude-haiku-4-5", USAGE)).toEqual({
      usd: 0.002,
      asOf: "2026-11-03",
    });
    // Cache reads cost a tenth of input unless the row says otherwise.
    expect(
      table.cost("anthropic", "claude-haiku-4-5", { input: 0, output: 0, cacheRead: 1_000_000 })
        ?.usd,
    ).toBeCloseTo(0.1);
    expect(table.cost("custom", "llama3:8b", USAGE)).toBeNull();
    // Every row is dated, so the page can say how fresh the estimate is.
    expect(PRICES.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.asOf))).toBe(true);
  });

  it("lets whoever runs the server put their own prices first, and refuses a row that is no price", () => {
    const own = parsePrices([
      { provider: "custom", model: "llama3", input: 0.2, output: 0.2, asOf: "2026-12-01" },
      { provider: "anthropic", model: "claude-haiku-4-5", input: 0.5, output: 2.5 },
    ]);
    const table = new PriceTable(own);
    expect(table.cost("custom", "llama3:8b", USAGE)?.usd).toBeCloseTo(0.00024);
    expect(table.find("anthropic", "claude-haiku-4-5")?.input).toBe(0.5);
    expect(() => parsePrices([{ provider: "custom", model: "x", input: "cheap" }])).toThrow(
      "Price row 1 is not a price: it needs provider, model, input and output (dollars per million tokens).",
    );
    expect(() => parsePrices({})).toThrow("Prices are a list of rows.");
  });

  it("says an estimate as money", () => {
    expect(usdText(12.4)).toBe("$12.40");
    expect(usdText(1250)).toBe("$1,250");
    expect(usdText(0.004)).toBe("under $0.01");
    expect(usdText(0)).toBe("$0.00");
  });

  it("knows a policy that limits nothing", () => {
    expect(spendUnset(normalizeSpend(undefined))).toBe(true);
    expect(spendUnset(normalizeSpend({ teams: { t: { day: 5 } } }))).toBe(false);
    expect(spendUnset(normalizeSpend({ teams: { t: { day: null, month: null } } }))).toBe(true);
  });
});

describe("limits per team and per project, with an estimated cost", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 30, 10, 0);
  let payments = "";
  let api = "";
  const spend = async (user: string) =>
    ((await h.call("GET", G("/spend"), user)).body as { spend: SpendView }).spend;
  const inbox = (user: string) =>
    (h.server.notifier.list(user) as Notification[]).filter((n) => n.tag.startsWith("spend:"));
  /** Say something in a session and answer how the turn ended. */
  const turn = async (user: string, project: string, session: string) => {
    const s = await h.join(user, user, project, session, session);
    expect(s.errors()).toEqual([]);
    const before = s.events().filter((e) => e.kind === "agent.turn.ended").length;
    s.send({ type: "directive", input: { text: "say hello", mode: "steer" } });
    await s.wait(() => s.events().filter((e) => e.kind === "agent.turn.ended").length > before);
    return s
      .events()
      .filter((e) => e.kind === "agent.turn.ended")
      .at(-1)?.payload as { reason: string; summary: string };
  };

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), {
      now: () => clock,
      checkKey: async () => ({ ok: true }),
      listModels: async () => [],
      // The workspace's key runs a model with a list price: one call a turn.
      buildKeyed: () => ({
        name: "claude-haiku-4-5",
        provider: "anthropic",
        complete: async (_req: ModelRequest) => ({
          text: "Done.",
          toolCalls: [],
          done: true,
          usage: USAGE,
        }),
      }),
    });
    await h.workspace("Acme", "ana", ["bo", "cy", "dee"]);
    await h.workspace("Beta", "zed");
    await h.call("POST", "/api/workspaces/acme/teams", "ana", { name: "Payments" });
    payments = h.server.orgs.orgs.orgs
      .find((o) => o.id === "acme")
      ?.teams.find((t) => t.name === "Payments")?.id as string;
    await h.call("POST", "/api/workspaces/acme/projects", "ana", { name: "API", teamId: payments });
    api = h.server.orgs.team(payments)?.team.projects[0]?.id as string;
    await h.call("PUT", `/api/workspaces/acme/teams/${payments}/members/bo`, "ana", {
      role: "lead",
    });
    await h.call("PUT", `/api/workspaces/acme/teams/${payments}/members/cy`, "ana", {
      role: "member",
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it("says plainly that no limit is set, and suggests one when the key is connected", async () => {
    const before = await spend("ana");
    expect(before.unset).toBe(true);
    // Four people: two million tokens a month each, and never under five million.
    expect(before.suggested).toEqual({ workspaceMonth: 8_000_000, cost: null });
    // A member is told whether a limit exists; the suggestion is the admin's to act on.
    expect(await spend("dee")).toMatchObject({ unset: true, suggested: null });
    expect(inbox("ana")).toEqual([]);
    expect((await h.call("PUT", "/api/workspaces/acme/model", "ana", { key: KEY })).status).toBe(
      200,
    );
    // The admin is told once, in words that say what it means; a member is not.
    expect(inbox("ana").map((n) => [n.title, n.body])).toEqual([
      [
        "The workspace has no spend limit set.",
        "No spend limit is set, so no model call is refused for spend. A limit of 8M tokens a month for the workspace is a place to start; set it in Settings, Workspace.",
      ],
    ]);
    expect(inbox("dee")).toEqual([]);
    await h.call("PUT", "/api/workspaces/acme/model", "ana", { key: KEY });
    expect(inbox("ana")).toHaveLength(1);
  });

  it("refuses a request that carries a key it does not know, naming it", async () => {
    const unknown = await h.call("PUT", G("/spend"), "ana", {
      workspace: { day: 5000 },
      departments: { payments: { day: 10 } },
    });
    expect(unknown.status).toBe(400);
    expect((unknown.body as { error: string }).error).toBe(
      '"departments" is not a spend limit. A request can set workspace, person, people, providers, teams and projects in tokens, the same under money in dollars, and tokensToo.',
    );
    // Nothing of a refused request is kept, the part it did know included.
    expect((await spend("ana")).unset).toBe(true);
    const inner = await h.call("PUT", G("/spend"), "ana", { workspace: { week: 5 } });
    expect(inner.status).toBe(400);
    expect((inner.body as { error: string }).error).toBe(
      '"week" is not part of a limit. A limit has day and month, each a number of tokens.',
    );
    // A limit on a team or a project that is not this workspace's would limit nothing.
    const team = await h.call("PUT", G("/spend"), "ana", { teams: { "beta-team": { day: 5 } } });
    expect(team.status).toBe(400);
    expect((team.body as { error: string }).error).toBe(
      "There is no team beta-team in this workspace.",
    );
    const project = await h.call("PUT", G("/spend"), "ana", {
      projects: { "beta-main": { day: 5 } },
    });
    expect((project.body as { error: string }).error).toBe(
      "There is no project beta-main in this workspace.",
    );
    // Only an admin sets them, and outside the workspace it does not exist.
    expect(
      (await h.call("PUT", G("/spend"), "bo", { teams: { [payments]: { day: 5 } } })).status,
    ).toBe(403);
    expect(
      (await h.call("PUT", G("/spend"), "zed", { teams: { [payments]: { day: 5 } } })).status,
    ).toBe(404);
    expect((await h.call("GET", G("/spend"), "zed")).status).toBe(404);
  });

  it("stops a team at its limit and leaves the other team alone", async () => {
    const set = await h.call("PUT", G("/spend"), "ana", { teams: { [payments]: { day: 2000 } } });
    expect(set.status).toBe(200);
    expect((set.body as { spend: SpendView }).spend.policy.teams).toEqual({
      [payments]: { day: 2000, month: null },
    });
    expect((await spend("ana")).unset).toBe(false);
    // Two turns of 1,200 tokens: the second crosses the limit, the third is refused.
    expect((await turn("cy", api, "cy-api")).reason).toBe("done");
    expect((await turn("bo", api, "bo-api")).reason).toBe("done");
    expect(await turn("cy", api, "cy-api")).toMatchObject({
      reason: "error",
      summary:
        "The Payments team has reached today's limit of 2k tokens. An admin can raise it in Settings, Workspace.",
    });
    // The other team's project is not Payments'.
    expect((await turn("dee", "acme-main", "dee-main")).reason).toBe("done");
    // The admin and the team's lead are told once. Cy, whose session it stopped, is told too,
    // and hers is the one marked as waiting on her: it reaches her when the app is closed
    // (docs/30_notifications.md). The others are not told.
    const told = (u: string) => inbox(u).filter((n) => n.verb === "reached");
    expect(told("ana").map((n) => n.title)).toEqual([
      "The Payments team reached a spend limit of 2k tokens.",
    ]);
    expect(told("ana")[0]?.waits).toBeUndefined();
    expect(told("bo").map((n) => n.waits)).toEqual([undefined]);
    expect(told("cy").map((n) => n.waits)).toEqual([true]);
    expect(told("dee")).toHaveLength(0);
    // It stops Bo's session next: his notice, told to him as a lead, now waits on him too.
    await turn("bo", api, "bo-api");
    expect(told("ana")).toHaveLength(1);
    expect(told("bo").map((n) => n.waits)).toEqual([true]);
    // Stopped again in the same period, nobody is told again.
    const before = told("cy")[0]?.at;
    await turn("cy", api, "cy-api");
    await turn("bo", api, "bo-api");
    expect(told("cy").map((n) => n.at)).toEqual([before]);
    expect(told("bo")).toHaveLength(1);
  });

  it("stops a project at its own limit", async () => {
    await h.call("PUT", G("/spend"), "ana", { projects: { "acme-main": { day: 2000 } } });
    expect((await turn("dee", "acme-main", "dee-main")).reason).toBe("done");
    expect(await turn("dee", "acme-main", "dee-main")).toMatchObject({
      reason: "error",
      summary:
        "The project Main has reached today's limit of 2k tokens. An admin can raise it in Settings, Workspace.",
    });
    // Saving the other card's limits (workspace, people, providers) keeps these.
    await h.call("PUT", G("/spend"), "ana", { workspace: { day: null, month: 1_000_000 } });
    const policy = (await spend("ana")).policy;
    expect(policy.teams[payments]).toEqual({ day: 2000, month: null });
    expect(policy.projects["acme-main"]).toEqual({ day: 2000, month: null });
  });

  it("shows an estimated cost beside the tokens, by team, project and person", async () => {
    const view = await spend("ana");
    // Four calls were answered: 4,800 tokens at 0.002 dollars a call.
    expect(view.workspace.day.used).toBe(4800);
    expect(view.workspace.day.cost).toBeCloseTo(0.008);
    const team = view.teams.find((t) => t.id === payments);
    expect(team?.name).toBe("Payments");
    expect(team?.day).toMatchObject({ limit: 2000, used: 2400 });
    expect(team?.day.cost).toBeCloseTo(0.004);
    // Every team is listed; a project is listed once it spent or has a limit.
    expect(view.teams).toHaveLength(2);
    expect(view.projects.map((p) => [p.id, p.teamId, p.day.used]).sort()).toEqual(
      [
        ["acme-main", h.server.orgs.project("acme-main")?.teamId, 2400],
        [api, payments, 2400],
      ].sort(),
    );
    expect(view.people.find((p) => p.id === "dee")?.day.cost).toBeCloseTo(0.004);
    // What the estimate rests on: every token had a price, read on the day the row says.
    expect(view.estimate.priced).toBe(4800);
    expect(view.estimate.unpriced).toBe(0);
    expect(view.estimate.asOf).toBe("2026-11-03");
    expect(view.estimate.rate).toBeCloseTo((0.002 / 1200) * 1_000_000);
    // A member reads their own use and its cost, and nobody else's.
    const mine = await spend("dee");
    expect(mine.mine.day).toMatchObject({ used: 2400 });
    expect(mine.mine.day.cost).toBeCloseTo(0.004);
    expect(mine.teams).toEqual([]);
    expect(mine.projects).toEqual([]);
    expect(mine.policy.teams).toEqual({});
  });

  it("rebuilds the team and project totals from the logs, and a new day starts them again", async () => {
    h.server.governance.reload();
    const again = await spend("ana");
    expect(again.teams.find((t) => t.id === payments)?.day.used).toBe(2400);
    expect(again.projects.find((p) => p.id === "acme-main")?.day.used).toBe(2400);
    expect(again.workspace.day.cost).toBeCloseTo(0.008);
    clock += 24 * 60 * 60 * 1000;
    expect((await turn("cy", api, "cy-api")).reason).toBe("done");
    const next = await spend("ana");
    expect(next.teams.find((t) => t.id === payments)?.day.used).toBe(1200);
  });
});
