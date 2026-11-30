/**
 * Team skills in the web client: the routes, the small helpers the page and the session share,
 * the Markdown reader behind a skill's body, and how a used skill and a raised draft are said.
 */

import { describe, expect, it } from "vitest";
import type { Notification } from "./api.js";
import { groupOf, isDecision, matchesFilter } from "./inbox.js";
import { parseHash } from "./router.js";
import { blocksOfMarkdown } from "./skillDoc.js";
import { promptNameOf, skillPaths, tidySkillName, turnOfHash } from "./skills.js";
import { describeCall } from "./stream/blocks.js";
import { inMyWorkspaces } from "./workspaces.js";

describe("the skills routes", () => {
  it("parses the library, one skill, the editor and a link from a session", () => {
    expect(parseHash("#/skills")).toMatchObject({ name: "skills", orgId: null, skillId: null });
    expect(parseHash(skillPaths.list("acme"))).toMatchObject({ name: "skills", orgId: "acme" });
    expect(parseHash(skillPaths.skill("acme", "rate-limiter"))).toMatchObject({
      orgId: "acme",
      skillId: "rate-limiter",
      edit: false,
    });
    expect(parseHash(skillPaths.edit("acme", "sk_1"))).toMatchObject({
      skillId: "sk_1",
      edit: true,
    });
    expect(parseHash(skillPaths.write("acme"))).toMatchObject({ orgId: "acme", write: true });
    expect(parseHash(skillPaths.fromProject("acme-main", "rate-limiter"))).toMatchObject({
      name: "skills",
      orgId: null,
      project: "acme-main",
      skill: "rate-limiter",
    });
  });

  it("opens a session at a turn, and reads the turn back from the address", () => {
    const href = skillPaths.sessionAt("acme-main", "s 1", 3);
    expect(href).toBe("#/p/acme-main/s/s%201?turn=3");
    expect(parseHash(href)).toMatchObject({ name: "session", sessionId: "s 1" });
    expect(turnOfHash(href)).toBe(3);
    expect(turnOfHash(skillPaths.sessionAt("p", "s", null))).toBeNull();
    expect(turnOfHash("#/p/a/s/b?turn=x")).toBeNull();
    expect(turnOfHash("#/p/a/s/b?title=T&turn=12")).toBe(12);
  });

  it("is inside a person's workspaces only when the workspace is theirs", () => {
    const me = {
      projects: [
        {
          orgId: "acme",
          orgName: "Acme",
          teamId: "t",
          teamName: "T",
          projectId: "acme-main",
          name: "Main",
        },
      ],
    };
    expect(inMyWorkspaces(parseHash("#/skills"), me)).toBe(true);
    expect(inMyWorkspaces(parseHash("#/skills/acme/x"), me)).toBe(true);
    expect(inMyWorkspaces(parseHash("#/skills/beta"), me)).toBe(false);
  });
});

describe("names", () => {
  it("tidies a name as a person types it", () => {
    expect(tidySkillName("Rate Limiter!")).toBe("rate-limiter-");
    expect(tidySkillName("  --x")).toBe("x");
    expect(tidySkillName("a".repeat(80)).length).toBe(64);
  });

  it("names a saved prompt from the words that say something", () => {
    expect(promptNameOf("Upload rate limiter with a burst allowance")).toBe(
      "upload-rate-limiter-burst-allowance",
    );
    expect(promptNameOf("The")).toBe("");
  });
});

describe("a skill's body, read as Markdown", () => {
  it("finds headings, lists, code, quotes and paragraphs in order", () => {
    const blocks = blocksOfMarkdown(
      [
        "# Title",
        "",
        "A paragraph",
        "on two lines.",
        "",
        "1. First",
        "2. Second",
        "   continued",
        "",
        "- a",
        "- b",
        "",
        "```",
        "- not a list",
        "```",
        "> quoted",
        "---",
      ].join("\n"),
    );
    expect(blocks).toEqual([
      { kind: "heading", level: 1, text: "Title" },
      { kind: "para", text: "A paragraph on two lines." },
      { kind: "list", ordered: true, items: ["First", "Second continued"] },
      { kind: "list", ordered: false, items: ["a", "b"] },
      { kind: "code", text: "- not a list" },
      { kind: "quote", text: "quoted" },
      { kind: "rule" },
    ]);
    expect(blocksOfMarkdown("")).toEqual([]);
  });
});

describe("how a session and the inbox say it", () => {
  it("says a read skill as one line: Used the skill", () => {
    const d = describeCall({
      id: "c",
      name: "skill.read",
      args: { name: "rate-limiter" },
      risk: "read",
    });
    expect(d.done).toBe("Used the skill rate-limiter");
    expect(d.doing).toBe("Reading the skill rate-limiter");
    expect(d.object).toBe("rate-limiter");
  });

  it("files a draft raised to a lead with what is addressed to them, not with what stops work", () => {
    const n: Notification = {
      id: "n1",
      userId: "lee",
      kind: "skill",
      title: "Rate limiter has a skill to keep: rate-limiter-api.",
      body: "Main · keep it, edit it or dismiss it",
      link: "henosis://p/acme-main/s/s1",
      at: 1,
      read: false,
    };
    expect(isDecision(n)).toBe(false);
    expect(groupOf(n)).toBe("mentions");
    expect(matchesFilter(n, "mentions")).toBe(true);
    expect(groupOf({ ...n, read: true })).toBe("done");
  });
});
