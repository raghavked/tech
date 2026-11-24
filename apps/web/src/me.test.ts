import { describe, expect, it } from "vitest";
import { HttpError, type Me, statusOf } from "./api.js";
import { loadingMe, type MeState, settleMe } from "./me.js";
import { recentsFor } from "./recents.js";

const project = (orgId: string, projectId: string) => ({
  orgId,
  orgName: orgId,
  teamId: `${orgId}-team`,
  teamName: "General",
  projectId,
  name: "Main",
});

const bo: Me = {
  user: { id: "bo", name: "Bo" },
  projects: [project("acme", "acme-main")],
  tenancy: "workspaces",
};

const held: MeState = { userId: "bo", data: bo, error: null, loading: false, stale: false };

describe("what the server says of the person", () => {
  it("never hands one person's answer to the next", () => {
    // Max signs in on the browser Bo used: while his own answer is on its way there is none.
    const next = loadingMe(held, "max", false);
    expect(next).toMatchObject({ userId: "max", data: null, loading: true, stale: false });
    // A read that fails for Max leaves him with nothing of Bo's either.
    expect(settleMe(next, "max", { error: "offline" })).toMatchObject({
      userId: "max",
      data: null,
      error: "offline",
    });
  });

  it("marks the old answer stale while it is read again, and fresh once the new one is in", () => {
    const reading = loadingMe(held, "bo", true);
    expect(reading).toMatchObject({ data: bo, loading: true, stale: true });
    const joined: Me = { ...bo, projects: [...bo.projects, project("beta", "beta-main")] };
    expect(settleMe(reading, "bo", { data: joined })).toEqual({
      userId: "bo",
      data: joined,
      error: null,
      loading: false,
      stale: false,
    });
    // A first read has nothing old to distrust.
    expect(loadingMe({ ...held, data: null }, "bo", true).stale).toBe(false);
  });

  it("keeps the person's own last answer when a reload fails", () => {
    expect(settleMe(loadingMe(held, "bo", true), "bo", { error: "503" })).toMatchObject({
      data: bo,
      error: "503",
      stale: false,
    });
  });
});

describe("recents a person may still see", () => {
  const recents = [
    { projectId: "acme-main", sessionId: "billing-1", title: "Billing page" },
    { projectId: "other-main", sessionId: "s", title: "Someone else's" },
  ];

  it("shows nothing until the server has answered", () => {
    expect(recentsFor(recents, null)).toEqual([]);
  });

  it("drops sessions of projects the person is not in on a server of workspaces", () => {
    expect(recentsFor(recents, bo).map((r) => r.sessionId)).toEqual(["billing-1"]);
    // In no workspace at all (just removed, or never placed): none of them.
    expect(recentsFor(recents, { ...bo, projects: [] })).toEqual([]);
  });

  it("keeps every recent on a one-org server, where a session opens by its id", () => {
    expect(recentsFor(recents, { ...bo, tenancy: "shared" })).toHaveLength(2);
    expect(recentsFor(recents, { projects: [] })).toHaveLength(2);
  });
});

describe("a read the server refused", () => {
  it("carries its status, so a page can tell missing from broken", () => {
    expect(statusOf(new HttpError(404, "404 Not Found for /api/invites/x"))).toBe(404);
    expect(statusOf(new HttpError(500, "500"))).toBe(500);
    // No answer at all (the browser's TypeError) has no status.
    expect(statusOf(new TypeError("Failed to fetch"))).toBeNull();
    expect(statusOf(null)).toBeNull();
  });
});
