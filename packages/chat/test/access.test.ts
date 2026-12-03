/**
 * Who gets into a group, who manages it once its creator has gone, how large a council may
 * be, and what of the log a person may be sent (visibility.ts).
 */
import { describe, expect, it } from "vitest";
import {
  COUNCIL_MEMBERS_CEILING,
  type CouncilMember,
  MAX_COUNCIL_MEMBERS,
  MAX_COUNCIL_ROUND_PLAN,
  MAX_DISCUSSION_ROUNDS,
} from "../src/events.js";
import { isHost, roleOf } from "../src/state.js";
import { Chat, type ChatDirectory } from "../src/store.js";
import {
  changesAccess,
  eventVisible,
  type Finds,
  viewChat,
  visibleEvents,
} from "../src/visibility.js";
import { ChatClientMessage } from "../src/wire.js";

const people: Record<string, string> = { ana: "Ana", bo: "Bo", dee: "Dee", cy: "Cy", eve: "Eve" };
const directory: ChatDirectory = {
  person: (id) => (people[id] ? { id, name: people[id] as string } : null),
  agent: (projectId, sessionId) =>
    sessionId === "s-cy" && projectId === "billing"
      ? { projectId, sessionId, title: "Cy's agent", ownerId: "cy" }
      : null,
  isLead: (id, scope) => id === "dee" && scope.projectId === "billing",
  scope: (scope) =>
    (!scope.projectId || scope.projectId === "billing") &&
    (!scope.teamId || scope.teamId === "pay"),
  inScope: (id, scope) => Boolean(people[id]) && (!scope.projectId || id !== "eve"),
};
const model = (userId: string): CouncilMember => ({
  kind: "agent",
  userId,
  profileId: `agent:${userId}`,
  name: `${people[userId] ?? userId}'s agent`,
});

describe("who gets into a group", () => {
  it("nobody adds themself to a group of a project or a team; anyone joins one of the whole organisation", () => {
    const chat = Chat.create("northwind", { directory });
    const rollout = chat.createGroup("ana", {
      name: "Rollout",
      scope: { projectId: "billing" },
      members: [{ kind: "human", userId: "bo" }],
    });
    // Cy is in the organisation and not in the group: she does not let herself in.
    expect(() => chat.addMember("cy", rollout.id, { kind: "human", userId: "cy" })).toThrow(
      /creator, a host or a lead/,
    );
    expect(() => chat.post("cy", rollout.id, "Cy let herself in.")).toThrow(/not a member/);
    // Nor does she bring her own agent into a group she is not in (its mentions would be hers to read).
    expect(() =>
      chat.addMember("cy", rollout.id, { kind: "agent", projectId: "billing", sessionId: "s-cy" }),
    ).toThrow(/owner|lead/);
    const team = chat.createGroup("ana", { name: "Payments", scope: { teamId: "pay" } });
    expect(() => chat.addMember("cy", team.id, { kind: "human", userId: "cy" })).toThrow(
      /creator, a host or a lead/,
    );
    // A lead of the scope adds her; then her own agent is hers to bring.
    chat.addMember("dee", rollout.id, { kind: "human", userId: "cy" });
    chat.addMember("cy", rollout.id, { kind: "agent", projectId: "billing", sessionId: "s-cy" });
    // A group of the whole organisation: "anyone can find and join it".
    const lobby = chat.createGroup("ana", { name: "Lobby" });
    chat.addMember("cy", lobby.id, { kind: "human", userId: "cy" });
    expect(chat.post("cy", lobby.id, "Hello").message.text).toBe("Hello");
    // Still nobody adds someone else without managing the group.
    expect(() => chat.addMember("cy", lobby.id, { kind: "human", userId: "bo" })).toThrow(
      /creator, a host or a lead/,
    );
  });

  it("refuses a group scoped to a team or project the organisation does not have", () => {
    const chat = Chat.create("northwind", { directory });
    expect(() =>
      chat.createGroup("ana", { name: "trojan", scope: { projectId: "acme-main" } }),
    ).toThrow(/not in this organisation/);
    expect(() => chat.createGroup("ana", { name: "trojan", scope: { teamId: "other" } })).toThrow(
      /not in this organisation/,
    );
    expect(Object.keys(chat.state().groups)).toEqual([]);
  });
});

describe("a creator who leaves", () => {
  it("hands the group to the person who has been in it longest, and manages nothing from outside", () => {
    const chat = Chat.create("northwind", { directory });
    const g = chat.createGroup("ana", {
      name: "leave-test",
      members: [
        { kind: "human", userId: "bo" },
        { kind: "human", userId: "cy" },
      ],
    });
    chat.removeMember("ana", g.id, { kind: "human", userId: "ana" });
    const after = chat.group(g.id);
    // Bo was added first: he is the host now, by an event on the record.
    expect(after.hosts).toEqual(["bo"]);
    expect(chat.events().at(-1)).toMatchObject({
      kind: "group.role.set",
      payload: { userId: "bo", role: "host" },
    });
    expect(roleOf(after, "bo")).toBe("host");
    expect(isHost(after, "bo")).toBe(true);
    // Ana created it and is out of it: no role, no powers.
    expect(roleOf(after, "ana")).toBeNull();
    expect(isHost(after, "ana")).toBe(false);
    expect(() => chat.removeMember("ana", g.id, { kind: "human", userId: "cy" })).toThrow(
      /creator, a host or a lead/,
    );
    expect(() => chat.rename("ana", g.id, "mine again")).toThrow(/creator, a host or a lead/);
    expect(() => chat.setRole("ana", g.id, "cy", "host")).toThrow(/creator or a lead/);
    // The new host manages it, and hands the keys on in turn.
    chat.addMember("bo", g.id, { kind: "human", userId: "dee" });
    chat.setRole("bo", g.id, "cy", "host");
    expect(chat.group(g.id).hosts).toEqual(["bo", "cy"]);
  });

  it("names nobody when a host stays, and nobody when the group is left empty", () => {
    const chat = Chat.create("northwind", { directory });
    const g = chat.createGroup("ana", {
      name: "hosted",
      members: [
        { kind: "human", userId: "bo" },
        { kind: "human", userId: "cy" },
      ],
    });
    chat.setRole("ana", g.id, "cy", "host");
    chat.removeMember("ana", g.id, { kind: "human", userId: "ana" });
    expect(chat.group(g.id).hosts).toEqual(["cy"]);
    const solo = chat.createGroup("ana", { name: "solo" });
    chat.removeMember("ana", solo.id, { kind: "human", userId: "ana" });
    expect(chat.group(solo.id).hosts).toEqual([]);
    expect(chat.group(solo.id).members).toEqual([]);
  });
});

describe("how large a council may be", () => {
  it("bounds the members, the discussion rounds and the round plan, on the wire and in the log", () => {
    const chat = Chat.create("northwind", { directory });
    const g = chat.createGroup("ana", { name: "Decide" });
    const convene = (extra: Record<string, unknown>) => ({
      type: "chat.council.convene",
      groupId: g.id,
      task: "think hard",
      members: [model("ana")],
      ...extra,
    });
    expect(ChatClientMessage.safeParse(convene({})).success).toBe(true);
    expect(ChatClientMessage.safeParse(convene({ discussionRounds: 300 })).success).toBe(false);
    expect(
      ChatClientMessage.safeParse(
        convene({
          members: Array.from({ length: COUNCIL_MEMBERS_CEILING + 1 }, (_, i) => model(`m${i}`)),
        }),
      ).success,
    ).toBe(false);
    expect(
      ChatClientMessage.safeParse(
        convene({ rounds: Array.from({ length: MAX_COUNCIL_ROUND_PLAN + 1 }, () => "individual") }),
      ).success,
    ).toBe(false);
    // The log refuses the same, whoever calls it.
    expect(() =>
      chat.convene("ana", g.id, {
        task: "t",
        members: [model("ana")],
        discussionRounds: MAX_DISCUSSION_ROUNDS + 1,
      }),
    ).toThrow(/at most/);
    expect(() =>
      chat.convene("ana", g.id, {
        task: "t",
        members: Array.from({ length: MAX_COUNCIL_MEMBERS + 1 }, (_, i) => model(`m${i}`)),
      }),
    ).toThrow(/at most/);
    expect(() =>
      chat.convene("ana", g.id, {
        task: "t",
        members: [model("ana")],
        rounds: Array.from({ length: MAX_COUNCIL_ROUND_PLAN + 1 }, () => "individual" as const),
      }),
    ).toThrow(/at most/);
    expect(
      chat.convene("ana", g.id, {
        task: "t",
        members: [model("ana")],
        discussionRounds: MAX_DISCUSSION_ROUNDS,
      }).discussionRounds,
    ).toBe(MAX_DISCUSSION_ROUNDS);
  });
});

describe("what of the log a person may be sent", () => {
  const finds: Finds = (g, userId) =>
    Boolean(directory.inScope?.(userId, g.scope)) || directory.isLead(userId, g.scope);

  it("a member reads their groups; an outsider reads no message, read mark or council", () => {
    const chat = Chat.create("northwind", { directory });
    const rollout = chat.createGroup("ana", {
      name: "Rollout",
      scope: { projectId: "billing" },
      members: [
        { kind: "human", userId: "bo" },
        { kind: "human", userId: "dee" },
      ],
    });
    chat.post("bo", rollout.id, "The launch code is 4471");
    chat.read("ana", rollout.id);
    const c = chat.convene("ana", rollout.id, {
      task: "Pick a rollout",
      members: [model("ana"), model("bo")],
      chair: model("dee"),
    });
    chat.instruct("bo", c.id, "agent:bo", "Prefer the smallest rollout");
    const state = chat.state();
    const events = chat.events();
    const sent = (who: string | null, f: Finds = finds) =>
      JSON.stringify(visibleEvents(state, events, who, f));

    // Bo wrote the instruction for his own model; Dee owns the chair; Ana convened and is neither.
    expect(sent("bo")).toContain("Prefer the smallest rollout");
    expect(sent("dee")).toContain("Prefer the smallest rollout");
    expect(sent("ana")).toContain("4471");
    expect(sent("ana")).not.toContain("Prefer the smallest rollout");
    // Cy is on the project and not in the group: she learns it exists and who is in it, no more.
    const cy = visibleEvents(state, events, "cy", finds);
    expect(cy.map((e) => e.kind)).toEqual([
      "chat.created",
      "group.created",
      "group.member.added",
      "group.member.added",
      "group.member.added",
    ]);
    expect(sent("cy")).not.toContain("4471");
    expect(sent("cy")).not.toContain("Pick a rollout");
    // Eve is outside the project: for her the group does not exist. Nor for nobody at all.
    expect(visibleEvents(state, events, "eve", finds).map((e) => e.kind)).toEqual(["chat.created"]);
    expect(visibleEvents(state, events, null, finds).map((e) => e.kind)).toEqual(["chat.created"]);
    // Without a rule for finding, only members see a group at all.
    expect(visibleEvents(state, events, "cy").map((e) => e.kind)).toEqual(["chat.created"]);

    // The folded state says the same.
    const cyView = viewChat(state, "cy", finds);
    expect(cyView.groups[rollout.id]?.name).toBe("Rollout");
    expect(cyView.messages[rollout.id]).toEqual([]);
    expect(cyView.councils).toEqual({});
    expect(cyView.reads).toEqual({});
    const anaView = viewChat(state, "ana", finds);
    expect(anaView.messages[rollout.id]?.map((m) => m.text)).toEqual(["The launch code is 4471"]);
    expect(anaView.councils[c.id]?.instructions).toEqual([]);
    expect(viewChat(state, "bo", finds).councils[c.id]?.instructions).toHaveLength(1);
    expect(viewChat(state, "eve", finds).groups).toEqual({});
    expect(viewChat(state, null, finds).groups).toEqual({});
  });

  it("the maker of a group sees it made; being added or taken out asks for the log again", () => {
    const chat = Chat.create("northwind", { directory });
    const seen: { kind: string; ana: boolean; again: boolean }[] = [];
    chat.onEvent((e, state) => {
      seen.push({
        kind: e.kind,
        ana: eventVisible(state, e, "ana"),
        again: changesAccess(state, e, "bo") || changesAccess(state, e, "ana"),
      });
    });
    const g = chat.createGroup("ana", { name: "Rollout", scope: { projectId: "billing" } });
    // Ana sees her group made and herself join it, as plain events: she holds all of it already.
    expect(seen).toEqual([
      { kind: "group.created", ana: true, again: false },
      { kind: "group.member.added", ana: true, again: false },
    ]);
    seen.length = 0;
    chat.post("ana", g.id, "before Bo");
    chat.addMember("ana", g.id, { kind: "human", userId: "bo" });
    chat.removeMember("ana", g.id, { kind: "human", userId: "bo" });
    // Bo was not there for the first message: joining, and leaving, each change what he may read.
    expect(seen.map((s) => [s.kind, s.again])).toEqual([
      ["message.posted", false],
      ["group.member.added", true],
      ["group.member.removed", true],
    ]);
  });
});
