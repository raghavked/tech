/**
 * Spend limits typed as money (governance.ts): a limit in dollars per day or month beside or
 * in place of a token limit, enforced on the estimated cost at list price; a model with no
 * known price counts by tokens only; and an admin's rule that a money limit needs a token
 * limit beside it. Acme has two teams: General (project Main) and Payments (project API).
 */
import type { ModelRequest } from "@henosis/runner";
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  moneyWithoutTokens,
  normalizeSpend,
  type SpendView,
  spendUnset,
} from "../src/governance.js";
import type { Notification } from "../src/notify.js";
import { PRICES } from "../src/prices.js";
import { type Harness, harness } from "./harness.js";

const KEY = "sk-ant-api03-ACMEACMEACMEACMEACMEACMEACMEACME-acme";
const G = (rest = "") => `/api/governance/acme${rest}`;
/** One call: 1,000 tokens in and 200 out. On the priced model that is 0.2 cents. */
const USAGE = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 };
const DAY = 86_400_000;
/** A model the price list knows, at a dollar a million tokens in and five out: 0.2 cents a call. */
const PRICED = PRICES.find((r) => r.provider === "anthropic" && r.input === 1 && r.output === 5)
  ?.model as string;
/** A model no row of the price list names. */
const UNPRICED = "a-model-with-no-price";

describe("a money limit as a policy", () => {
  it("is kept beside the token limits, and only while it says something", () => {
    expect(normalizeSpend({ workspace: { day: 5 } })).toEqual({
      workspace: { day: 5, month: null },
      person: { day: null, month: null },
      people: {},
      providers: {},
      teams: {},
      projects: {},
    });
    const p = normalizeSpend({
      money: { workspace: { month: 250.005 }, teams: { t: { day: 12 } }, people: { x: {} } },
    });
    // Dollars to the cent; a cap that names no limit is no cap.
    expect(p.money).toEqual({
      workspace: { day: null, month: 250.01 },
      person: { day: null, month: null },
      people: {},
      providers: {},
      teams: { t: { day: 12, month: null } },
      projects: {},
    });
    expect(spendUnset(p)).toBe(false);
    expect(normalizeSpend({ money: { workspace: { day: 0 } } }).money).toBeUndefined();
    expect(normalizeSpend({ tokensToo: true }).tokensToo).toBe(true);
    expect(normalizeSpend({ tokensToo: "yes" }).tokensToo).toBeUndefined();
  });

  it("says where a money limit stands with no token limit beside it", () => {
    const name = (kind: string, id: string) => `${kind} ${id}`;
    expect(moneyWithoutTokens(normalizeSpend({ workspace: { day: 5 } }), name)).toBeNull();
    expect(
      moneyWithoutTokens(
        normalizeSpend({ workspace: { month: 5 }, money: { workspace: { month: 9 } } }),
        name,
      ),
    ).toBeNull();
    expect(moneyWithoutTokens(normalizeSpend({ money: { workspace: { day: 9 } } }), name)).toBe(
      "The workspace has a money limit for the day and no token limit for it. Set the token limit, or stop requiring one.",
    );
    // A person's own money limit is covered by the token limit everyone has.
    expect(
      moneyWithoutTokens(
        normalizeSpend({ person: { month: 5 }, money: { people: { bo: { month: 3 } } } }),
        name,
      ),
    ).toBeNull();
    expect(
      moneyWithoutTokens(normalizeSpend({ money: { teams: { pay: { month: 3 } } } }), name),
    ).toMatch(/^team pay has a money limit for the month/);
  });
});

describe("money limits on a server of workspaces", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 30, 10, 0);
  let payments = "";
  let api = "";
  /** The model the workspace's key runs: the one its admin picked, else one with a list price. */
  let model = PRICED;
  const spend = async (user: string) =>
    ((await h.call("GET", G("/spend"), user)).body as { spend: SpendView }).spend;
  const put = (body: unknown, user = "ana") => h.call("PUT", G("/spend"), user, body);
  const said = (res: { body: unknown }) => (res.body as { error: string }).error;
  const inbox = (user: string) =>
    (h.server.notifier.list(user) as Notification[]).filter((n) => n.tag.startsWith("spend:"));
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
      buildKeyed: () => ({
        get name() {
          return model;
        },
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
    await h.call("PUT", `/api/workspaces/acme/teams/${payments}/members/cy`, "ana", {
      role: "member",
    });
    await h.call("PUT", `/api/workspaces/acme/teams/${payments}/members/bo`, "ana", {
      role: "lead",
    });
    await h.call("PUT", "/api/workspaces/acme/model", "ana", { key: KEY });
  });
  afterAll(async () => {
    await h.close();
  });

  it("an admin sets a limit in dollars in place of tokens; a member and an outsider cannot", async () => {
    expect((await put({ money: { workspace: { day: 0.01 } } }, "bo")).status).toBe(403);
    expect((await put({ money: { workspace: { day: 0.01 } } }, "zed")).status).toBe(404);
    const set = await put({ money: { workspace: { day: 0.01 } } });
    expect(set.status).toBe(200);
    const view = (set.body as { spend: SpendView }).spend;
    expect(view.unset).toBe(false);
    expect(view.policy.workspace).toEqual({ day: null, month: null });
    expect(view.policy.money?.workspace).toEqual({ day: 0.01, month: null });
    expect(view.workspace.day).toEqual({ limit: null, used: 0, cost: null, limitUsd: 0.01 });
    expect(view.workspace.month).toEqual({ limit: null, used: 0, cost: null });
    // Saving token limits (the other cards) keeps the money limits, and the other way round.
    await put({ workspace: { day: null, month: 9_000_000 } });
    await put({ money: { teams: { [payments]: { month: 40 } } } });
    const after = (await spend("ana")).policy;
    expect(after.workspace).toEqual({ day: null, month: 9_000_000 });
    expect(after.money?.workspace).toEqual({ day: 0.01, month: null });
    expect(after.money?.teams).toEqual({ [payments]: { day: null, month: 40 } });
    await put({ workspace: { day: null, month: null }, money: { teams: {} } });
  });

  it("refuses a request that is not money limits, naming what is wrong", async () => {
    expect(said(await put({ money: { workspace: { day: -1 } } }))).toBe(
      "A limit is a number of dollars, or empty for no limit.",
    );
    expect(said(await put({ money: { workspace: { week: 5 } } }))).toBe(
      '"week" is not part of a limit. A limit has day and month, each a number of dollars.',
    );
    expect(said(await put({ money: { departments: {} } }))).toBe(
      '"departments" is not a money limit. Money limits are set for workspace, person, people, providers, teams, projects.',
    );
    expect(said(await put({ money: { teams: { "beta-team": { day: 5 } } } }))).toBe(
      "There is no team beta-team in this workspace.",
    );
    expect(said(await put({ money: "fifty dollars" }))).toBe("Send the money limits as an object.");
    expect(said(await put({ tokensToo: "yes" }))).toBe("tokensToo is true or false.");
    expect((await spend("ana")).policy.money?.workspace).toEqual({ day: 0.01, month: null });
  });

  it("stops the workspace at its money limit, on the estimated cost, and says estimated", async () => {
    // Five calls of 0.2 cents reach one cent; the fourth crosses 80 % of it.
    for (let i = 0; i < 5; i++)
      expect((await turn("dee", "acme-main", "dee-m")).reason).toBe("done");
    const refused = await turn("dee", "acme-main", "dee-m");
    expect(refused).toMatchObject({
      reason: "error",
      summary:
        "The workspace has reached today's limit of $0.01, by estimated cost at list price. An admin can raise it in Settings, Workspace.",
    });
    // Another person, another project: the workspace's limit holds them too.
    expect((await turn("cy", api, "cy-api")).reason).toBe("error");
    const view = await spend("ana");
    expect(view.workspace.day.used).toBe(6000);
    expect(view.workspace.day.cost).toBeCloseTo(0.01);
    expect(view.workspace.day.limitUsd).toBe(0.01);
    // The admin was told at 80 % and at the limit; both notices say the figure is an estimate.
    const told = inbox("ana").map((n) => `${n.verb}: ${n.body}`);
    expect(told).toContain(
      "has used: The workspace has used under $0.01 of today's limit of $0.01, by estimated cost at list price. At the limit, model calls stop until the period ends or an admin raises it.",
    );
    expect(
      told.some((t) =>
        t.startsWith(
          "reached: The workspace has reached today's limit of $0.01, by estimated cost at list price.",
        ),
      ),
    ).toBe(true);
    // Dee, whose session it stopped, is told once and it waits on her.
    expect(
      inbox("dee")
        .filter((n) => n.verb === "reached")
        .map((n) => n.waits),
    ).toEqual([true]);
  });

  it("a model with no known price counts by tokens only: the money limit does not hold it, and the view says which", async () => {
    clock += DAY;
    model = UNPRICED;
    await put({ money: { workspace: { day: 0.01 } } });
    // Ten calls: by estimate they cost nothing, because nothing is known of their price.
    for (let i = 0; i < 10; i++)
      expect((await turn("dee", "acme-main", "dee-m")).reason).toBe("done");
    const view = await spend("ana");
    expect(view.workspace.day.used).toBe(12_000);
    expect(view.workspace.day.cost).toBeNull();
    expect(view.estimate.unpricedModels).toEqual([
      { provider: "anthropic", model: UNPRICED, tokens: 12_000 },
    ]);
    // Which models those are is the admin's to read.
    expect((await spend("dee")).estimate.unpricedModels).toBeUndefined();
    // A token limit holds them.
    await put({ workspace: { day: 13_000, month: null } });
    expect((await turn("dee", "acme-main", "dee-m")).reason).toBe("done");
    expect((await turn("dee", "acme-main", "dee-m")).summary).toBe(
      "The workspace has reached today's limit of 13k tokens. An admin can raise it in Settings, Workspace.",
    );
    await put({ workspace: { day: null, month: null }, money: { workspace: {} } });
    model = PRICED;
  });

  it("an admin can require a token limit beside every money limit", async () => {
    clock += DAY;
    await put({ money: { workspace: { day: 5 }, teams: { [payments]: { month: 20 } } } });
    const refused = await put({ tokensToo: true });
    expect(refused.status).toBe(400);
    expect(said(refused)).toBe(
      "This workspace requires a token limit beside every money limit. The workspace has a money limit for the day and no token limit for it. Set the token limit, or stop requiring one.",
    );
    expect((await spend("ana")).policy.tokensToo).toBeUndefined();
    await put({ workspace: { day: 2_000_000, month: null } });
    expect(said(await put({ tokensToo: true }))).toBe(
      "This workspace requires a token limit beside every money limit. The Payments team has a money limit for the month and no token limit for it. Set the token limit, or stop requiring one.",
    );
    expect(
      (await put({ teams: { [payments]: { day: null, month: 5_000_000 } }, tokensToo: true }))
        .status,
    ).toBe(200);
    expect((await spend("ana")).policy.tokensToo).toBe(true);
    // From then on a money limit alone is refused, and so is taking the token limit away.
    expect(said(await put({ money: { person: { day: 1 } } }))).toMatch(
      /^This workspace requires a token limit beside every money limit\. Every person has a money limit for the day/,
    );
    expect(said(await put({ workspace: { day: null, month: null } }))).toMatch(
      /The workspace has a money limit for the day and no token limit for it/,
    );
    expect((await put({ tokensToo: false })).status).toBe(200);
    expect((await put({ money: { person: { day: 1 } } })).status).toBe(200);
    await put({
      workspace: { day: null, month: null },
      teams: {},
      money: { workspace: {}, person: {}, teams: {} },
    });
    expect((await spend("ana")).unset).toBe(true);
  });

  it("holds a person and a team to their own money limits, and each reads their own", async () => {
    clock += DAY;
    await put({
      money: {
        person: { day: 0.01 },
        people: { bo: { day: 0.02 } },
        teams: { [payments]: { day: 0.01 } },
      },
    });
    // A member reads the money limit that is theirs, not other people's and not the teams'.
    const mine = (await spend("dee")).policy;
    expect(mine.money?.person).toEqual({ day: 0.01, month: null });
    expect(mine.money?.people).toEqual({});
    expect(mine.money?.teams).toEqual({});
    expect((await spend("dee")).mine.day.limitUsd).toBe(0.01);
    expect((await spend("bo")).mine.day.limitUsd).toBe(0.02);
    // Dee spends her cent in Main; the sixth call is hers to be refused.
    for (let i = 0; i < 5; i++)
      expect((await turn("dee", "acme-main", "dee-p")).reason).toBe("done");
    expect((await turn("dee", "acme-main", "dee-p")).summary).toBe(
      "dee has reached today's limit of $0.01, by estimated cost at list price. An admin can raise it in Settings, Workspace.",
    );
    // Bo has a limit of his own and is not stopped by hers.
    expect((await turn("bo", "acme-main", "bo-p")).reason).toBe("done");
    // The Payments team: five calls between two people, then the team is stopped.
    for (let i = 0; i < 3; i++) expect((await turn("cy", api, "cy-p")).reason).toBe("done");
    for (let i = 0; i < 2; i++) expect((await turn("bo", api, "bo-p2")).reason).toBe("done");
    expect((await turn("cy", api, "cy-p")).summary).toBe(
      "The Payments team has reached today's limit of $0.01, by estimated cost at list price. An admin can raise it in Settings, Workspace.",
    );
    const view = await spend("ana");
    expect(view.teams.find((t) => t.id === payments)?.day.limitUsd).toBe(0.01);
    expect(view.people.find((p) => p.id === "bo")).toMatchObject({ own: true });
    expect(view.people.find((p) => p.id === "bo")?.day.limitUsd).toBe(0.02);
  });
});
