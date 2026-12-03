/**
 * What a workspace and a person may hold (limits.ts): server options with environment
 * variables, and a refusal at each that says the limit and what to do about it.
 */
import { COUNCIL_MEMBERS_CEILING } from "@henosis/chat";
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ZodError, z } from "zod";
import type { ConnectorsListing } from "../src/connectorsApi.js";
import { DEFAULT_LIMITS, limitsFromEnv, resolveLimits } from "../src/limits.js";
import { schemaSentence } from "../src/schemaSentence.js";
import { type Harness, harness } from "./harness.js";

describe("the limits as options", () => {
  it("has defaults a company of a few hundred does not meet", () => {
    expect(DEFAULT_LIMITS).toEqual({
      teams: 200,
      projects: 1000,
      invites: 500,
      workspacesPerPerson: 5,
      connectors: 100,
      personalConnectors: 5,
      councilMembers: 8,
    });
    expect(resolveLimits(undefined)).toEqual(DEFAULT_LIMITS);
    expect(resolveLimits({ teams: 400 })).toEqual({ ...DEFAULT_LIMITS, teams: 400 });
  });

  it("reads each from the environment and stops at a value that is no limit, naming the variable", () => {
    expect(limitsFromEnv({})).toEqual({});
    expect(
      limitsFromEnv({
        HENOSIS_MAX_TEAMS: "400",
        HENOSIS_MAX_PROJECTS: " 5000 ",
        HENOSIS_MAX_INVITES: "2000",
        HENOSIS_MAX_WORKSPACES_PER_PERSON: "3",
        HENOSIS_MAX_CONNECTORS: "250",
        HENOSIS_MAX_PERSONAL_CONNECTORS: "10",
        HENOSIS_MAX_COUNCIL_MEMBERS: "12",
        HENOSIS_MAX_SOMETHING_ELSE: "9",
      }),
    ).toEqual({
      teams: 400,
      projects: 5000,
      invites: 2000,
      workspacesPerPerson: 3,
      connectors: 250,
      personalConnectors: 10,
      councilMembers: 12,
    });
    // An empty variable keeps the default.
    expect(limitsFromEnv({ HENOSIS_MAX_TEAMS: "" })).toEqual({});
    expect(() => limitsFromEnv({ HENOSIS_MAX_TEAMS: "many" })).toThrow(
      "HENOSIS_MAX_TEAMS=many is not a limit; use a whole number of 1 or more",
    );
    expect(() => limitsFromEnv({ HENOSIS_MAX_PROJECTS: "0" })).toThrow(/HENOSIS_MAX_PROJECTS=0/);
    expect(() => limitsFromEnv({ HENOSIS_MAX_INVITES: "1.5" })).toThrow(/HENOSIS_MAX_INVITES/);
    // The wire carries so many council members and no more, whatever the server would allow.
    expect(() =>
      limitsFromEnv({ HENOSIS_MAX_COUNCIL_MEMBERS: String(COUNCIL_MEMBERS_CEILING + 1) }),
    ).toThrow(`at most ${COUNCIL_MEMBERS_CEILING}`);
  });

  it("says a list past its size in words, a council's members above all", () => {
    const tooMany = (field: string) => {
      const r = z
        .object({ [field]: z.array(z.string()).max(3) })
        .safeParse({ [field]: ["a", "b", "c", "d"] });
      return schemaSentence(r.success ? null : (r.error as ZodError));
    };
    expect(tooMany("members")).toBe(
      "Not sent. A council holds at most 3 member models. Take some out and convene again.",
    );
    expect(tooMany("paths")).toBe("Not sent. The paths list holds at most 3.");
  });
});

describe("a refusal at each limit says the limit and what to do", () => {
  let h: Harness;
  const W = (rest = "") => `/api/workspaces/acme${rest}`;
  const refused = async (method: string, path: string, user: string, body: unknown) => {
    const res = await h.call(method, path, user, body);
    return [res.status, (res.body as { error?: string } | null)?.error ?? ""];
  };

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), {
      limits: {
        teams: 2,
        projects: 2,
        invites: 3,
        workspacesPerPerson: 1,
        connectors: 2,
        personalConnectors: 1,
        councilMembers: 2,
      },
      // No connector here is ever reached: a name does not resolve in a test.
      egress: {
        resolve: async () => {
          throw new Error("no network in a test");
        },
      },
    });
    await h.workspace("Acme", "ana", ["bo", "cy"]);
  });
  afterAll(async () => {
    await h.close();
  });

  it("workspaces per person, teams, projects and open invitations", async () => {
    expect(await refused("POST", "/api/workspaces", "ana", { name: "Second" })).toEqual([
      409,
      "One person can make 1 workspaces. Ask for an invitation to another, or ask whoever runs the server to raise the limit (HENOSIS_MAX_WORKSPACES_PER_PERSON).",
    ]);
    expect((await h.call("POST", W("/teams"), "ana", { name: "Payments" })).status).toBe(201);
    expect(await refused("POST", W("/teams"), "ana", { name: "Growth" })).toEqual([
      409,
      "A workspace holds 2 teams and this one is full. Whoever runs the server can raise the limit (HENOSIS_MAX_TEAMS).",
    ]);
    expect((await h.call("POST", W("/projects"), "ana", { name: "API" })).status).toBe(201);
    expect(await refused("POST", W("/projects"), "ana", { name: "Web" })).toEqual([
      409,
      "A workspace holds 2 projects and this one is full. Whoever runs the server can raise the limit (HENOSIS_MAX_PROJECTS).",
    ]);
    // Two open links were made bringing Bo and Cy in; the third fills the workspace's three.
    expect((await h.call("POST", W("/invites"), "ana", {})).status).toBe(201);
    expect(await refused("POST", W("/invites"), "ana", {})).toEqual([
      409,
      "A workspace keeps 3 invitations open. Withdraw one you no longer need. Whoever runs the server can raise the limit (HENOSIS_MAX_INVITES).",
    ]);
  });

  it("counts a person's own connectors against the person, never against the workspace", async () => {
    const add = (user: string, name: string, scope: "personal" | "workspace") =>
      h.call("POST", W("/connectors"), user, {
        name,
        url: `https://${name.toLowerCase()}.example.com/mcp`,
        scope,
      });
    const own = async (user: string) =>
      ((await h.call("GET", W("/connectors"), user)).body as ConnectorsListing).connectors.filter(
        (c) => c.scope === "personal" && c.owner === user,
      ).length;
    // Bo and Cy each add one of their own: neither is in the other's way.
    expect((await add("bo", "BoTracker", "personal")).status).toBe(201);
    expect((await add("cy", "CyTracker", "personal")).status).toBe(201);
    const second = await add("bo", "BoSecond", "personal");
    expect(second.status).toBe(409);
    expect((second.body as { error: string }).error).toBe(
      "One person holds 1 connectors of their own in a workspace. Remove one of yours first, or ask an admin to add it for everyone.",
    );
    expect(await own("bo")).toBe(1);
    expect(await own("cy")).toBe(1);
    // The workspace's own two are still free: three personal ones took none of them.
    expect((await add("ana", "AnaOwn", "personal")).status).toBe(201);
    const before = (
      (await h.call("GET", W("/connectors"), "ana")).body as ConnectorsListing
    ).connectors.filter((c) => c.scope === "workspace").length;
    for (let i = before; i < 2; i++)
      expect((await add("ana", `Shared${i}`, "workspace")).status).toBe(201);
    const full = await add("ana", "OneMore", "workspace");
    expect(full.status).toBe(409);
    expect((full.body as { error: string }).error).toBe(
      "A workspace holds 2 connectors for everyone. Remove one first, or ask whoever runs the server to raise the limit (HENOSIS_MAX_CONNECTORS).",
    );
    // What the page reads as the limit: the workspace's for an admin, a person's own otherwise.
    expect(((await h.call("GET", W("/connectors"), "ana")).body as ConnectorsListing).max).toBe(2);
    expect(((await h.call("GET", W("/connectors"), "bo")).body as ConnectorsListing).max).toBe(1);
  });

  it("a council of more members than the server allows, in words", async () => {
    const s = await h.chat("ana", "Ana", "acme");
    s.send({ type: "chat.create", name: "Design", members: [] });
    const made = await s.wait(() => s.events().find((e) => e.kind === "group.created"));
    const member = (who: string) => ({
      kind: "agent",
      userId: who,
      profileId: `agent:${who}`,
      name: `${who}'s agent`,
    });
    s.send({
      type: "chat.council.convene",
      groupId: made.payload.groupId,
      task: "Pick a cache",
      members: ["ana", "bo", "cy"].map(member),
    });
    await s.wait(() => s.errors().length > 0);
    expect(s.errors()).toEqual([
      "A council holds at most 2 member models and this one names 3. Take one out and convene again.",
    ]);
    expect(s.events().some((e) => e.kind === "council.convened")).toBe(false);
    // Two is a council.
    s.send({
      type: "chat.council.convene",
      groupId: made.payload.groupId,
      task: "Pick a cache",
      members: ["ana", "bo"].map(member),
    });
    await s.wait(() => s.events().some((e) => e.kind === "council.convened"));
    // Past what the wire carries at all, the answer is still a sentence, never "did not understand".
    s.send({
      type: "chat.council.convene",
      groupId: made.payload.groupId,
      task: "Pick a cache",
      members: Array.from({ length: COUNCIL_MEMBERS_CEILING + 1 }, (_, i) => member(`m${i}`)),
    });
    await s.wait(() => s.errors().length > 1);
    expect(s.errors()[1]).toBe(
      `Not sent. A council holds at most ${COUNCIL_MEMBERS_CEILING} member models. Take some out and convene again.`,
    );
  });
});
