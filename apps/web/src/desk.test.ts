import type { ChatMember } from "@henosis/chat";
import { mentionsIn, splitMentions } from "@henosis/chat";
import { describe, expect, it } from "vitest";
import type { Notification } from "./api.js";
import {
  DESK_AUTHOR,
  DESK_MEMBER,
  isDesk,
  isDeskCard,
  parseDeskMessage,
  waitedWords,
  withDesk,
} from "./desk.js";
import { groupOf, kindOf, matchesFilter } from "./inbox.js";

const note = (kind: Notification["kind"]): Notification => ({
  id: "n1",
  userId: "bo",
  kind,
  title: "",
  body: "",
  link: "henosis://inbox",
  at: 0,
  read: false,
});

describe("the desk in the client", () => {
  it("knows its own messages from an agent's", () => {
    expect(isDesk({ kind: "agent", ...DESK_AUTHOR })).toBe(true);
    expect(isDesk({ kind: "agent", projectId: "p", sessionId: "desk" })).toBe(false);
    expect(isDesk({ kind: "human", userId: "desk" })).toBe(false);
  });

  it("completes and marks @desk in a group it is not a member of", () => {
    const members: ChatMember[] = [{ kind: "human", userId: "bo", name: "Bo" }];
    expect(withDesk(members)).toEqual([...members, DESK_MEMBER]);
    const runs = splitMentions("@desk where is Main, @Bo?", withDesk(members));
    expect(runs.filter((r) => r.member).map((r) => r.text)).toEqual(["@desk", "@Bo"]);
    // The server resolves mentions against the members alone: the desk is not one of them.
    expect(mentionsIn("@desk where is Main?", members)).toEqual([]);
  });

  it("reads the sources out of a message the desk posted", () => {
    const text =
      "This is what the record says.\nStaging runs Postgres 16. [1]\n\nSources:\n[1] memory db.staging <#/memory/acme>\n[2] Billing page <#/p/acme-main/s/billing?turn=2>";
    expect(parseDeskMessage(text)).toEqual({
      body: "This is what the record says.\nStaging runs Postgres 16. [1]",
      sources: [
        { n: 1, label: "memory db.staging", route: "#/memory/acme" },
        { n: 2, label: "Billing page", route: "#/p/acme-main/s/billing?turn=2" },
      ],
    });
    // A message with no sources is all body, and a line that is not a source is not a link.
    expect(parseDeskMessage("I could not find that.")).toEqual({
      body: "I could not find that.",
      sources: [],
    });
    expect(parseDeskMessage("x\n\nSources:\n[1] evil <javascript:alert(1)>").sources).toEqual([]);
  });

  it("says how long a thing has waited in the workspace's own hours", () => {
    expect(waitedWords(0.4, true)).toBe("under an hour");
    expect(waitedWords(5, true)).toBe("5 working hours");
    expect(waitedWords(5, false)).toBe("5 hours");
    expect(waitedWords(16, true)).toBe("2 working days");
    expect(waitedWords(72, false)).toBe("3 days");
  });

  it("shows a question and a reminder as cards, and files the desk's items with the mentions", () => {
    expect(isDeskCard(note("question"))).toBe(true);
    expect(isDeskCard(note("followup"))).toBe(true);
    expect(isDeskCard(note("answer"))).toBe(false);
    expect(isDeskCard(note("mention"))).toBe(false);
    for (const kind of ["question", "answer", "followup"] as const) {
      expect(kindOf(note(kind))).toBe("mention");
      expect(groupOf(note(kind))).toBe("mentions");
      expect(matchesFilter(note(kind), "mentions")).toBe(true);
      expect(matchesFilter(note(kind), "needs-you")).toBe(false);
    }
  });
});
