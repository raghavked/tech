/**
 * Five more lists that grew with a company and were still answered whole: a workspace's open
 * invitations, the projects the audit trail's filter offers, the people under each provider
 * of the usage report, the member models the convene sheet lists, and the people of the
 * spend limits. Each is a page, filtered on the server, and for the people of the workspace
 * only.
 */
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, harness } from "./harness.js";

const people = Array.from({ length: 40 }, (_, i) => `m${String(i + 1).padStart(2, "0")}`);

interface Invite {
  id: string;
  email: string | null;
  role: string;
  state: string;
}
interface InvitesPage {
  invites: Invite[];
  total: number;
  matched: number;
  offset: number;
  next: number | null;
}
interface SpendPerson {
  id: string;
  name: string;
  month: { used: number; limit: number | null };
}
interface Spend {
  policy: { people: Record<string, { day: number | null; month: number | null }> };
  people: SpendPerson[];
  peopleTotal: number;
  peopleMatched: number;
  peopleOffset: number;
  peopleNext: number | null;
  watch: SpendPerson[];
  watchTotal: number;
  moneyPeople: SpendPerson[];
}

describe("more lists by page", () => {
  let h: Harness;
  let teamId: string;
  let projectId: string;

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), { keysSecret: "a-secret-for-this-test-only" });
    await h.workspace("Acme", "ana", people);
    await h.workspace("Beta", "zed", ["yan"]);
    const mine = (await h.call("GET", "/api/workspaces", "ana")).body as {
      workspaces: { id: string; teams: { id: string; projects: { id: string }[] }[] }[];
    };
    const team = mine.workspaces[0]?.teams[0];
    teamId = team?.id as string;
    projectId = team?.projects[0]?.id as string;
    for (let i = 1; i <= 30; i++)
      expect(
        (
          await h.call("POST", "/api/workspaces/acme/projects", "ana", {
            name: `Project ${String(i).padStart(2, "0")}`,
            teamId,
          })
        ).status,
      ).toBe(201);
    const s = await h.join("m01", "M01", projectId, "acme-s1", "Parser work");
    s.send({ type: "directive", input: { text: "Build a parser" } });
    await s.waitKind("agent.turn.ended");
  }, 60_000);
  afterAll(() => h.close());

  it("answers a workspace's invitations a page at a time, and its members with the newest few", async () => {
    for (let i = 0; i < 25; i++)
      expect(
        (
          await h.call("POST", "/api/workspaces/acme/invites", "ana", {
            role: i % 5 === 0 ? "admin" : "member",
          })
        ).status,
      ).toBe(201);
    const members = (await h.call("GET", "/api/workspaces/acme/members", "ana")).body as {
      invites: Invite[];
      invitesOpen: number;
    };
    // An invitation with no address stays open after a person used it: the 40 the people
    // joined with, and these 25.
    expect(members.invitesOpen).toBe(65);
    expect(members.invites).toHaveLength(10);
    // A member is told of none.
    const asMember = (await h.call("GET", "/api/workspaces/acme/members", "m07")).body as {
      invites: Invite[];
      invitesOpen: number;
    };
    expect(asMember).toMatchObject({ invites: [], invitesOpen: 0 });

    const first = (await h.call("GET", "/api/workspaces/acme/invites?state=open&limit=10", "ana"))
      .body as InvitesPage;
    expect(first).toMatchObject({ total: 65, matched: 65, offset: 0, next: 10 });
    expect(first.invites).toHaveLength(10);
    const last = (
      await h.call("GET", "/api/workspaces/acme/invites?state=open&limit=10&offset=60", "ana")
    ).body as InvitesPage;
    expect(last.invites).toHaveLength(5);
    expect(last.next).toBeNull();
    const admins = (await h.call("GET", "/api/workspaces/acme/invites?state=open&q=admin", "ana"))
      .body as InvitesPage;
    expect(admins.matched).toBe(5);
    expect(admins.invites.every((i) => i.role === "admin")).toBe(true);
    // No request is answered with more than the most a page may hold.
    const every = (await h.call("GET", "/api/workspaces/acme/invites?limit=100000", "ana"))
      .body as InvitesPage;
    expect(every.total).toBe(65);
    expect(every.invites.length).toBeLessThanOrEqual(200);

    // Withdrawing answers the page the admin was on, without the one withdrawn.
    const gone = last.invites[0] as Invite;
    const after = await h.call(
      "DELETE",
      `/api/workspaces/acme/invites/${gone.id}?state=open&limit=10&offset=60`,
      "ana",
    );
    expect(after.status).toBe(200);
    const page = after.body as InvitesPage;
    expect(page).toMatchObject({ total: 64, offset: 60 });
    // A withdrawn invitation is still listed when every state is asked for.
    const all = (await h.call("GET", "/api/workspaces/acme/invites?limit=1", "ana"))
      .body as InvitesPage;
    expect(all.total).toBe(65);
    expect(page.invites.map((i) => i.id)).not.toContain(gone.id);

    // Not for a member, and not for anybody outside.
    expect((await h.call("GET", "/api/workspaces/acme/invites", "m07")).status).toBe(403);
    expect((await h.call("GET", "/api/workspaces/acme/invites", "zed")).status).toBe(404);
    expect((await h.call("GET", "/api/workspaces/acme/invites", null)).status).toBe(401);
  });

  it("offers the audit trail's filter a few projects and finds the rest by name", async () => {
    const trail = (await h.call("GET", "/api/governance/acme/audit?limit=5", "ana")).body as {
      facets: { projects: { id: string; name: string }[]; projectsTotal: number };
    };
    expect(trail.facets.projectsTotal).toBe(31);
    expect(trail.facets.projects).toHaveLength(20);
    const found = (await h.call("GET", "/api/governance/acme/audit/projects?q=project%2027", "ana"))
      .body as {
      projects: { id: string; name: string }[];
      total: number;
      matched: number;
      next: number | null;
    };
    expect(found).toMatchObject({ total: 31, matched: 1, next: null });
    expect(found.projects[0]?.name).toBe("Project 27");
    const late = found.projects[0]?.id as string;
    // A project that is filtered by is among the ones offered, wherever it sorts.
    const filtered = (
      await h.call("GET", `/api/governance/acme/audit?limit=5&project=${late}`, "ana")
    ).body as { facets: { projects: { id: string }[] } };
    expect(filtered.facets.projects.map((p) => p.id)).toContain(late);
    const paged = (
      await h.call("GET", "/api/governance/acme/audit/projects?limit=10&offset=30", "ana")
    ).body as { projects: unknown[]; next: number | null };
    expect(paged.projects).toHaveLength(1);
    expect(paged.next).toBeNull();
    const greedy = (await h.call("GET", "/api/governance/acme/audit/projects?limit=100000", "ana"))
      .body as { projects: unknown[] };
    expect(greedy.projects.length).toBeLessThanOrEqual(200);

    // A member reads no trail and no list of its projects; outside, the workspace is not there.
    expect((await h.call("GET", "/api/governance/acme/audit/projects", "m07")).status).toBe(403);
    expect((await h.call("GET", "/api/governance/acme/audit/projects", "zed")).status).toBe(404);
    expect((await h.call("GET", "/api/governance/acme/audit/projects", null)).status).toBe(401);
    expect((await h.call("POST", "/api/governance/acme/audit/projects", "ana", {})).status).toBe(
      405,
    );
  });

  it("names the heaviest people under each provider of the usage report, and how many there are", async () => {
    const usage = (await h.call("GET", "/api/usage?org=acme&providerPeople=1", "ana")).body as {
      byProvider: { provider: string; users: unknown[]; usersTotal: number }[];
    };
    expect(usage.byProvider.length).toBeGreaterThan(0);
    for (const p of usage.byProvider) {
      expect(p.users.length).toBeLessThanOrEqual(1);
      expect(p.usersTotal).toBeGreaterThanOrEqual(p.users.length);
    }
    const next = (
      await h.call("GET", "/api/usage?org=acme&providerPeople=1&providerPeopleOffset=5", "ana")
    ).body as { byProvider: { users: unknown[]; usersTotal: number }[] };
    expect(next.byProvider.every((p) => p.users.length === 0)).toBe(true);
    const plain = (await h.call("GET", "/api/usage?org=acme", "ana")).body as {
      byProvider: { users: unknown[] }[];
    };
    expect(plain.byProvider.every((p) => p.users.length <= 20)).toBe(true);
  });

  it("tells the convene sheet the viewer's own model and the chair it proposes, whatever the page", async () => {
    const dir = (await h.call("GET", "/api/chat/acme/directory?limit=5", "m33")).body as {
      models: { profileId: string; ownerId: string | null }[];
      modelsTotal: number;
      modelsInAll: number;
      convene: {
        mine: { ownerId: string | null } | null;
        chair: { ownerId: string | null } | null;
      };
    };
    expect(dir.models).toHaveLength(5);
    expect(dir.modelsInAll).toBeGreaterThanOrEqual(41);
    // m33's own model is far down the list and is named all the same.
    expect(dir.models.some((m) => m.ownerId === "m33")).toBe(false);
    expect(dir.convene.mine?.ownerId).toBe("m33");
    expect(dir.convene.chair).not.toBeNull();
    // The filter finds a model by its owner's name, a page at a time.
    const found = (await h.call("GET", "/api/chat/acme/directory?q=m17&limit=5", "m33")).body as {
      models: { ownerId: string | null }[];
      modelsTotal: number;
    };
    expect(found.modelsTotal).toBe(1);
    expect(found.models[0]?.ownerId).toBe("m17");
    // Outside the workspace there is nothing to read.
    expect([403, 404]).toContain((await h.call("GET", "/api/chat/acme/directory", "zed")).status);
  });

  it("answers the people of the spend limits a page at a time and changes only the ones named", async () => {
    const first = (
      (await h.call("GET", "/api/governance/acme/spend", "ana")).body as {
        spend: Spend;
      }
    ).spend;
    expect(first.peopleTotal).toBe(41);
    expect(first.peopleMatched).toBe(41);
    expect(first.people).toHaveLength(25);
    expect(first.peopleNext).toBe(25);
    // The heaviest spender of the month is first: the one person who ran a turn.
    expect(first.people[0]?.id).toBe("m01");
    const some = (
      (await h.call("GET", "/api/governance/acme/spend?q=m3&limit=4&offset=4", "ana")).body as {
        spend: Spend;
      }
    ).spend;
    expect(some.peopleMatched).toBe(10);
    expect(some.people.map((p) => p.id)).toEqual(["m34", "m35", "m36", "m37"]);
    expect(some.peopleNext).toBe(8);
    const greedy = (
      (await h.call("GET", "/api/governance/acme/spend?limit=100000", "ana")).body as {
        spend: Spend;
      }
    ).spend;
    expect(greedy.people.length).toBeLessThanOrEqual(200);

    // Two people get limits of their own, one request each: the second leaves the first.
    const one = await h.call("PUT", "/api/governance/acme/spend?q=m3&limit=4", "ana", {
      peopleChanges: { m38: { day: null, month: 500_000 } },
    });
    expect(one.status).toBe(200);
    // m01 has spent: a limit of one token puts them at it.
    const two = await h.call("PUT", "/api/governance/acme/spend?q=m3&limit=4", "ana", {
      peopleChanges: { m01: { day: null, month: 1 } },
    });
    expect(two.status).toBe(200);
    const after = (two.body as { spend: Spend }).spend;
    expect(after.policy.people).toEqual({
      m38: { day: null, month: 500_000 },
      m01: { day: null, month: 1 },
    });
    // The answer to a change is the page the admin was on.
    expect(after.people.map((p) => p.id)).toEqual(["m30", "m31", "m32", "m33"]);
    // The person at their limit is watched, whatever page they are on.
    expect(after.watchTotal).toBe(1);
    expect(after.watch.map((p) => p.id)).toEqual(["m01"]);
    // Lifting one names it alone.
    const lifted = await h.call("PUT", "/api/governance/acme/spend", "ana", {
      peopleChanges: { m38: { day: null, month: null } },
    });
    expect((lifted.body as { spend: Spend }).spend.policy.people).toEqual({
      m01: { day: null, month: 1 },
    });
    // Both at once is refused, and so is a change that is not a limit.
    expect(
      (
        await h.call("PUT", "/api/governance/acme/spend", "ana", {
          people: {},
          peopleChanges: { m02: { day: 1, month: null } },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.call("PUT", "/api/governance/acme/spend", "ana", {
          peopleChanges: { m02: { day: "lots" } },
        })
      ).status,
    ).toBe(400);

    // A money limit of one person: the page can name them wherever they sort.
    const money = await h.call("PUT", "/api/governance/acme/spend?limit=1", "ana", {
      money: { people: { m40: { day: null, month: 20 } } },
    });
    expect(money.status).toBe(200);
    const withMoney = (money.body as { spend: Spend }).spend;
    expect(withMoney.people).toHaveLength(1);
    expect(withMoney.moneyPeople.map((p) => p.id)).toEqual(["m40"]);

    // A member reads their own and nobody else's; a member cannot change anything.
    const mine = (
      (await h.call("GET", "/api/governance/acme/spend?limit=50", "m07")).body as {
        spend: Spend;
      }
    ).spend;
    expect(mine).toMatchObject({ people: [], peopleTotal: 0, watch: [], moneyPeople: [] });
    expect(
      (
        await h.call("PUT", "/api/governance/acme/spend", "m07", {
          peopleChanges: { m07: { day: null, month: 9e9 } },
        })
      ).status,
    ).toBe(403);
    expect((await h.call("GET", "/api/governance/acme/spend", "zed")).status).toBe(404);
    expect((await h.call("GET", "/api/governance/acme/spend", null)).status).toBe(401);
  });
});
