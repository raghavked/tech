/**
 * What the chat sheets and the groups list decide without a browser: where Tab goes inside a
 * modal sheet, and which groups a person may join on their own (what the New group sheet's
 * scope cards promise).
 */
import type { Group } from "@henosis/chat";
import { describe, expect, it } from "vitest";
import type { Me } from "../api.js";
import { copy } from "../copy.js";
import { canJoin, TEXT_MAX, trapStep } from "./shared.js";

describe("trapStep: Tab inside a modal sheet", () => {
  it("wraps from the last stop to the first and back", () => {
    expect(trapStep(5, 4, false)).toBe(0);
    expect(trapStep(5, 0, true)).toBe(4);
  });
  it("leaves the steps in between to the browser", () => {
    expect(trapStep(5, 2, false)).toBeNull();
    expect(trapStep(5, 2, true)).toBeNull();
    expect(trapStep(5, 0, false)).toBeNull();
    expect(trapStep(5, 4, true)).toBeNull();
  });
  it("pulls focus back in when it is outside the sheet", () => {
    expect(trapStep(5, -1, false)).toBe(0);
    expect(trapStep(5, -1, true)).toBe(4);
  });
  it("does nothing when the sheet has no stop", () => {
    expect(trapStep(0, -1, false)).toBeNull();
  });
});

describe("canJoin: the scope decides who joins on their own", () => {
  const group = (scope: Group["scope"], members: string[] = ["ana"]): Group => ({
    id: "grp_1",
    name: "everyone",
    purpose: "",
    scope,
    createdBy: "ana",
    members: members.map((userId) => ({ kind: "human", userId, name: userId })),
    hosts: [],
    createdSeq: 0,
    lastSeq: 0,
    lastMessageSeq: -1,
  });
  const me: Me = {
    user: { id: "cy", name: "Cy" },
    projects: [
      {
        projectId: "billing",
        name: "Billing",
        teamId: "pay",
        teamName: "Payments",
        orgId: "nw",
        orgName: "Northwind",
      },
    ],
  };

  it("a group for the whole organisation takes anyone who is not in it yet", () => {
    expect(canJoin(group({}), "cy", me, "nw")).toBe(true);
    expect(canJoin(group({}, ["ana", "cy"]), "cy", me, "nw")).toBe(false);
  });
  it("a team's group takes the people on that team", () => {
    expect(canJoin(group({ teamId: "pay" }), "cy", me, "nw")).toBe(true);
    expect(canJoin(group({ teamId: "growth" }), "cy", me, "nw")).toBe(false);
    expect(canJoin(group({ teamId: "pay" }), "cy", null, "nw")).toBe(false);
    // The same team id in another organisation is another team.
    expect(canJoin(group({ teamId: "pay" }), "cy", me, "other")).toBe(false);
  });
  it("a project's group is by invitation", () => {
    expect(canJoin(group({ teamId: "pay", projectId: "billing" }), "cy", me, "nw")).toBe(false);
  });
});

describe("the limit a message, a task and an instruction share", () => {
  it("is the wire's 4,000 characters, said in a sentence", () => {
    expect(TEXT_MAX).toBe(4000);
    expect(copy.chat.tooLong(TEXT_MAX, 7500)).toBe(
      "Messages hold up to 4,000 characters. This one has 7,500.",
    );
  });
});
