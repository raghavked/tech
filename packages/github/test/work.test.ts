/**
 * The pull request's comment carries the work: the files the session changed, each with the
 * link that opens that change beside the session, so a reviewer lands in the same session
 * the team worked in.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { HenosisServer } from "@henosis/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitHubAdapter, MAX_WORK_FILES } from "../src/adapter.js";
import { FakeGitHubClient } from "../src/client.js";
import { type CommentInput, prComment } from "../src/comment.js";

const base: CommentInput = {
  sessionId: "s-guide",
  agent: "Ana's agent",
  mode: "Solo",
  team: "the Docs team",
  url: "https://app.example/#/p/docs/s/s-guide",
  sentence: "Waiting for a steer.",
  goal: "Write the onboarding guide",
  plan: null,
  gate: null,
  tokens: {
    spent: 1200,
    budget: null,
    input: 900,
    output: 300,
    cache: 0,
    estimate: null,
    actual: null,
  },
  hash: "ab".repeat(32),
  replayUrl: null,
  auditUrl: null,
};

describe("the PR comment's work section", () => {
  it("lists the changed files with their counts, who wrote them and a link to each change", () => {
    const body = prComment({
      ...base,
      work: {
        files: [
          {
            path: "docs/onboarding_guide.md",
            plus: 31,
            minus: 0,
            by: "Ana's agent",
            url: "https://app.example/#/p/docs/s/s-guide?file=docs%2Fonboarding_guide.md&view=changes",
          },
          { path: "notes.md", plus: 2, minus: 1, by: "Bo", url: null },
        ],
        more: 3,
        url: "https://app.example/#/p/docs/s/s-guide?view=changes",
      },
    });
    const lines = body.split("\n");
    const at = lines.indexOf("### The work — 5 files changed");
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe(
      "- [`docs/onboarding_guide.md`](https://app.example/#/p/docs/s/s-guide?file=docs%2Fonboarding_guide.md&view=changes) · +31 −0 · Ana's agent",
    );
    // Without an app address the path is still named, as plain code.
    expect(lines[at + 2]).toBe("- `notes.md` · +2 −1 · Bo");
    expect(lines[at + 3]).toBe("- and 3 more");
    expect(body).toContain(
      "[Open the changes beside the session](https://app.example/#/p/docs/s/s-guide?view=changes)",
    );
    // The work sits above the tokens; the last line is still the replay hash.
    expect(at).toBeLessThan(lines.findIndex((l) => l.startsWith("### Tokens")));
    expect(body.trimEnd().split("\n").at(-1)).toMatch(/replays to `/);
  });

  it("says nothing of work when the session changed no file", () => {
    expect(prComment(base)).not.toContain("### The work");
    expect(prComment({ ...base, work: null })).not.toContain("### The work");
    expect(prComment({ ...base, work: { files: [], more: 0, url: null } })).not.toContain(
      "### The work",
    );
  });
});

describe("the adapter computes the work from the session's log", () => {
  let root: string;
  let server: HenosisServer;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "henosis-github-work-"));
    writeFileSync(
      join(root, "orgs.json"),
      JSON.stringify({
        orgs: [
          {
            id: "nw",
            name: "Northwind",
            teams: [{ id: "docs", name: "Docs", projects: [{ id: "guide", name: "Guide" }] }],
          },
        ],
      }),
    );
    server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
  });
  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("links every changed file to its change in the Work panel, and counts the rest", async () => {
    const github = new FakeGitHubClient();
    const adapter = new GitHubAdapter({
      server,
      client: github,
      prs: { "s-guide": "northwind/handbook#7" },
      coalesceMs: 0,
      appBaseUrl: "https://henosis.example.com/",
    });
    const s = server.host("s-guide", "Onboarding guide", "guide", "ana").session;
    s.join("main", { id: "ana", kind: "human", name: "Ana" }, "owner");
    s.join("main", { id: "bo", kind: "human", name: "Bo" }, "contributor");
    s.writeFile("main", "agent", "docs/guide.md", "# Guide\n\nOne.\nTwo.\n");
    s.edit("main", "bo", "docs/guide.md", "# Guide\n\nOne.\nTwo, by Bo.\nThree.\n");
    // Made and removed again: it ends as it began and is not listed.
    s.writeFile("main", "agent", "scratch.txt", "x");
    s.deleteFile("main", "agent", "scratch.txt");

    const input = adapter.commentInput("guide", "s-guide");
    expect(input?.work).toEqual({
      files: [
        {
          path: "docs/guide.md",
          plus: 5,
          minus: 0,
          by: "Bo",
          url: "https://henosis.example.com/#/p/guide/s/s-guide?file=docs%2Fguide.md&view=changes",
        },
      ],
      more: 0,
      url: "https://henosis.example.com/#/p/guide/s/s-guide?view=changes",
    });
    const body = adapter.render("guide", "s-guide") ?? "";
    expect(body).toContain("### The work — 1 file changed");
    expect(body).toContain("[Open the session](https://henosis.example.com/#/p/guide/s/s-guide)");

    // Past the cap the rest are counted, not listed.
    for (let i = 0; i < MAX_WORK_FILES + 2; i++)
      s.writeFile("main", "agent", `src/f${i}.mjs`, "x\n");
    const many = adapter.commentInput("guide", "s-guide")?.work;
    expect(many?.files).toHaveLength(MAX_WORK_FILES);
    expect(many?.more).toBe(3);

    // Without an app address there is nothing to link to, and the comment says so by linking nothing.
    const bare = new GitHubAdapter({ server, client: github, coalesceMs: 0 });
    expect(bare.commentInput("guide", "s-guide")?.work?.files[0]?.url).toBeNull();
    expect(bare.commentInput("guide", "s-guide")?.work?.url).toBeNull();
    adapter.stop();
  });
});
