/**
 * Team skills (docs/22_skills.md): the library, who may do what in it, the open format, and
 * capture from what worked: each signal, drafted once, not where a skill already covers the
 * directive, by the workspace's own model only on the workspace's own key.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activePlan } from "@henosis/kernel";
import {
  type Actor,
  DEFAULT_APPROVAL_POLICY,
  DEFAULT_SESSION_POLICY,
  MAIN_BRANCH,
  type SessionPolicy,
} from "@henosis/protocol";
import {
  defaultTools,
  type Model,
  type ModelRequest,
  type ModelResponse,
  ScriptedModel,
} from "@henosis/runner";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionHost } from "../src/host.js";
import { HenosisServer, type ServerOptions } from "../src/server.js";
import {
  ASK_PATTERN,
  assembleDraft,
  draftPrompt,
  findSpans,
  parseDraft,
  promptOffer,
  SKILL_DRAFT_SYSTEM,
} from "../src/skillCapture.js";
import {
  cleanSkillName,
  importEntries,
  parseSkillMarkdown,
  type Skill,
  type SkillBundle,
  SkillRegistry,
  skillMarkdown,
} from "../src/skills.js";
import { FileStore } from "../src/store/index.js";

const M = MAIN_BRANCH;
const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const bo: Actor = { id: "bo", kind: "human", name: "Bo" };
// The owner alone decides a deploy here, and nothing else waits on a vote.
const policy: SessionPolicy = {
  ...DEFAULT_SESSION_POLICY,
  approvals: { ...DEFAULT_APPROVAL_POLICY, exec: "none", irreversible: "owner" },
};
const NOTE = "Also write `docs/limits.md` with the limits and how to change them";

const roots: string[] = [];
const servers: HenosisServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function start(opts: Partial<ServerOptions> = {}, users?: unknown): HenosisServer {
  const root = mkdtempSync(join(tmpdir(), "henosis-skills-"));
  roots.push(root);
  if (users) writeFileSync(join(root, "users.json"), JSON.stringify(users));
  const server = new HenosisServer({
    root,
    model: new ScriptedModel(),
    // No shell: the stand-in then finishes without a test run to approve.
    tools: defaultTools().withoutHostTools(),
    defaultPolicy: policy,
    ...opts,
  });
  servers.push(server);
  return server;
}

function open(server: HenosisServer, id: string, title: string, planFirst = false): SessionHost {
  const sh = server.project("default").session(id, {
    title,
    ownerId: "ana",
    ownerName: "Ana",
    policy: { planFirst },
  });
  sh.session.join(M, ana, "owner");
  return sh;
}

const skillsOf = (server: HenosisServer, org = "default"): Skill[] => server.skills.list(org);
/** The watcher looks a moment after the last word: wait until it has drafted `n` skills. */
const drafted = (server: HenosisServer, n: number) =>
  vi.waitFor(() => expect(skillsOf(server).length).toBe(n), { timeout: 4000, interval: 20 });
const settle = () => new Promise((r) => setTimeout(r, 200));

/** A plan sent back with a note, proposed again, approved, and the work done. */
async function revisedThenApproved(server: HenosisServer, id: string, goal: string, note = NOTE) {
  const sh = open(server, id, `Session ${id}`, true);
  sh.session.directive(M, "ana", { text: goal });
  await sh.drive();
  sh.session.decidePlan(M, "ana", activePlan(sh.session.state())?.id ?? "", "revise", note);
  await sh.drive();
  sh.session.ratePlan(M, "ana", activePlan(sh.session.state())?.id ?? "", 5);
  await sh.drive();
  expect(sh.session.state().turns.at(-1)?.summary).toMatch(/^DONE /);
  return sh;
}

describe("the library", () => {
  it("keeps a skill with its versions, its uses and where it came from", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-skills-"));
    roots.push(root);
    const store = new FileStore(root);
    const reg = new SkillRegistry(store);
    const made = reg.create(
      "acme",
      { name: "Rate Limiter!", description: "When a limiter is asked for.", body: "1. Do it." },
      { id: "ana", name: "Ana" },
      "proposed",
    );
    expect(made.name).toBe("rate-limiter");
    expect(made.status).toBe("proposed");
    expect(made.keptBy).toBeNull();

    const kept = reg.keep("acme", made.id, { id: "lee", name: "Lee" });
    expect(kept.status).toBe("active");
    expect(kept.keptBy).toBe("lee");

    const edited = reg.edit(
      "acme",
      made.id,
      { body: "1. Do it well.", note: "said how" },
      { id: "lee", name: "Lee" },
    );
    expect(edited.version).toBe(2);
    expect(edited.history).toEqual([
      expect.objectContaining({ version: 1, by: "lee", body: "1. Do it.", note: "said how" }),
    ]);
    // An edit that changes no word is not a version.
    expect(
      reg.edit("acme", made.id, { body: "1. Do it well." }, { id: "lee", name: "Lee" }).version,
    ).toBe(2);

    // An agent in the workspace is told of it and reads it; the reading is a use.
    const access = reg.accessFor("acme", "acme-main", "s1");
    expect(access.list()).toEqual([
      { name: "rate-limiter", description: "When a limiter is asked for." },
    ]);
    expect(access.read("rate-limiter", { branch: "main", turn: 3, agentId: "agent" })).toContain(
      "1. Do it well.",
    );
    const used = reg.get("acme", made.id);
    expect(used?.useCount).toBe(1);
    expect(used?.uses[0]).toMatchObject({ sessionId: "s1", projectId: "acme-main", turn: 3 });

    // Retired, it is told to nobody and read by nobody; restored, it is back.
    reg.retire("acme", made.id, { id: "lee", name: "Lee" });
    expect(access.list()).toEqual([]);
    expect(() =>
      access.read("rate-limiter", { branch: "main", turn: 4, agentId: "agent" }),
    ).toThrow(/no skill named/);
    expect(reg.keep("acme", made.id, { id: "lee", name: "Lee" }).status).toBe("active");

    // It is all in the store's `skills` document, and a second registry reads it back.
    expect(new SkillRegistry(store).get("acme", "rate-limiter")?.version).toBe(2);
  });

  it("scopes a skill to the workspace or to one project, and never names two alike", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-skills-"));
    roots.push(root);
    const reg = new SkillRegistry(new FileStore(root));
    const by = { id: "lee", name: "Lee" };
    reg.create("acme", { name: "deploys", description: "d", body: "b" }, by, "active");
    const second = reg.create(
      "acme",
      { name: "deploys", description: "d", body: "b", projectId: "acme-web" },
      by,
      "active",
    );
    expect(second.name).toBe("deploys-2");
    expect(
      reg.create("acme", { name: "export", description: "d", body: "b" }, by, "active").name,
    ).toBe("export-2");
    expect(reg.inScope("acme", "acme-web").map((s) => s.name)).toEqual([
      "deploys-2",
      "deploys",
      "export-2",
    ]);
    expect(reg.inScope("acme", "acme-api").map((s) => s.name)).toEqual(["deploys", "export-2"]);
    // A prompt is a skill people start from; it is not told to agents.
    reg.create("acme", { name: "ask", description: "d", body: "b", kind: "prompt" }, by, "active");
    expect(reg.inScope("acme", null).map((s) => s.name)).not.toContain("ask");
    expect(reg.inScope("acme", null, "prompt").map((s) => s.name)).toEqual(["ask"]);
    expect(() =>
      reg.create("acme", { name: "!!", description: "d", body: "b" }, by, "active"),
    ).toThrow(/needs a name/);
  });

  it("writes and reads the open format: a SKILL.md with name and description in front matter", () => {
    const md = skillMarkdown({
      name: "rate-limiter",
      description: 'Use for: a limiter. It says "why" too.',
      body: "# Steps\n\n1. One",
    });
    expect(md.startsWith("---\nname: rate-limiter\ndescription: ")).toBe(true);
    expect(parseSkillMarkdown(md)).toEqual({
      name: "rate-limiter",
      description: 'Use for: a limiter. It says "why" too.',
      body: "# Steps\n\n1. One",
    });
    // What other tools write: a block scalar, a quoted value, extra keys.
    const theirs = [
      "---",
      "name: PDF Forms",
      "description: >",
      "  Fill PDF forms.",
      "  Use when a form is named.",
      "license: MIT",
      "---",
      "Read the form first.",
    ].join("\n");
    expect(parseSkillMarkdown(theirs)).toEqual({
      name: "pdf-forms",
      description: "Fill PDF forms. Use when a form is named.",
      body: "Read the form first.",
    });
    expect(() => parseSkillMarkdown("# just a document")).toThrow(/front matter/);
    expect(() => parseSkillMarkdown("---\nname: x\n---\nbody")).toThrow(/description/);
    expect(cleanSkillName("  Hello, World  ")).toBe("hello-world");
    expect(importEntries({ markdown: md }).entries[0]?.name).toBe("rate-limiter");
    expect(() => importEntries({ skills: [{ name: "x" }] })).toThrow(/needs a name, a description/);
  });
});

describe("the library over HTTP on a one-org server", () => {
  const users = {
    users: [
      { id: "ada", name: "Ada", orgs: [{ orgId: "default", role: "admin" }] },
      { id: "lee", name: "Lee", teams: [{ teamId: "default", role: "lead" }] },
      { id: "mia", name: "Mia", projects: [{ projectId: "default", role: "member" }] },
    ],
  };
  const setup = async () => {
    const server = start({}, users);
    const base = `http://127.0.0.1:${await server.listen(0)}`;
    const call = async (method: string, path: string, user: string | null, body?: unknown) => {
      const res = await fetch(`${base}${path}${user ? `?user=${user}` : ""}`, {
        method,
        ...(body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      return { status: res.status, text, headers: res.headers, body: parsed as never };
    };
    return { server, call };
  };
  const draft = { name: "changelog", description: "When a release ships.", body: "1. Write it." };

  it("lets members read and propose, and leads and admins keep, edit and retire", async () => {
    const { call } = await setup();
    // A member's skill is a proposal; a lead's is active at once.
    const proposed = await call("POST", "/api/skills/default", "mia", draft);
    expect(proposed.status).toBe(201);
    const p = (proposed.body as { skill: Skill; can: { manage: boolean } }).skill;
    expect(p.status).toBe("proposed");
    expect((proposed.body as { can: { manage: boolean } }).can.manage).toBe(false);
    for (const act of ["keep", "retire", "restore"])
      expect((await call("POST", `/api/skills/default/${p.id}/${act}`, "mia", {})).status).toBe(
        403,
      );
    expect((await call("PUT", `/api/skills/default/${p.id}`, "mia", { body: "x" })).status).toBe(
      403,
    );
    expect(
      (await call("PUT", "/api/skills/default/settings", "lee", { autoKeep: true })).status,
    ).toBe(403);

    // A lead keeps it, edits it (a new version), retires it and restores it.
    const kept = await call("POST", `/api/skills/default/${p.id}/keep`, "lee", {});
    expect((kept.body as { skill: Skill }).skill).toMatchObject({
      status: "active",
      keptBy: "lee",
    });
    const edited = await call("PUT", `/api/skills/default/${p.id}`, "lee", {
      body: "1. Write it.\n2. Link the pull request.",
      note: "the link",
    });
    expect((edited.body as { skill: Skill }).skill.version).toBe(2);
    expect((await call("POST", `/api/skills/default/${p.id}/restore`, "lee", {})).status).toBe(409);
    expect(
      (
        (await call("POST", `/api/skills/default/${p.id}/retire`, "lee", {})).body as {
          skill: Skill;
        }
      ).skill.status,
    ).toBe("retired");
    expect((await call("POST", `/api/skills/default/${p.id}/keep`, "lee", {})).status).toBe(409);
    expect(
      (
        (await call("POST", `/api/skills/default/${p.id}/restore`, "lee", {})).body as {
          skill: Skill;
        }
      ).skill.status,
    ).toBe("active");

    // Everyone in it reads the list and one skill, by id or by name, with its history.
    const list = await call("GET", "/api/skills/default", "mia");
    const rows = (list.body as { skills: (Skill & { versions: number })[] }).skills;
    expect(rows.map((s) => [s.name, s.status, s.versions])).toEqual([["changelog", "active", 2]]);
    expect(rows[0]).not.toHaveProperty("history");
    const one = await call("GET", "/api/skills/default/changelog", "mia");
    expect((one.body as { skill: Skill }).skill.history[0]?.body).toBe("1. Write it.");

    // The admin alone sets how drafts are kept.
    const set = await call("PUT", "/api/skills/default/settings", "ada", { autoKeep: true });
    expect((set.body as { settings: { autoKeep: boolean } }).settings.autoKeep).toBe(true);
    // Nobody at all, and a name that is not a person's, get nothing.
    expect((await call("GET", "/api/skills/default", null)).status).toBe(401);
    expect((await call("GET", "/api/skills/default", "agent")).status).toBe(404);
    expect((await call("GET", "/api/skills/no-such-org", "lee")).status).toBe(404);
    expect((await call("GET", "/api/skills/default/sk_nope", "lee")).status).toBe(404);
    expect((await call("POST", "/api/skills/default", "lee", { name: "x" })).status).toBe(400);
  });

  it("exports every skill as a bundle and as SKILL.md, and imports both", async () => {
    const { call, server } = await setup();
    await call("POST", "/api/skills/default", "lee", draft);
    await call("POST", "/api/skills/default", "mia", { ...draft, name: "release notes" });
    const gone = await call("POST", "/api/skills/default", "lee", { ...draft, name: "old way" });
    await call(
      "POST",
      `/api/skills/default/${(gone.body as { skill: Skill }).skill.id}/retire`,
      "lee",
      {},
    );

    const bundle = (await call("GET", "/api/skills/default/export", "mia")).body as SkillBundle;
    expect(bundle.format).toBe("henosis.skills");
    expect(bundle.workspace.id).toBe("default");
    // One entry per skill that is not retired, each with its own SKILL.md.
    expect(bundle.skills.map((s) => [s.name, s.status, s.file])).toEqual([
      ["changelog", "active", "changelog/SKILL.md"],
      ["release-notes", "proposed", "release-notes/SKILL.md"],
    ]);
    expect(parseSkillMarkdown(bundle.skills[0]?.markdown ?? "").body).toBe("1. Write it.");

    const file = await call("GET", "/api/skills/default/changelog/SKILL.md", "mia");
    expect(file.headers.get("content-type")).toContain("text/markdown");
    expect(file.headers.get("content-disposition")).toContain('filename="SKILL.md"');
    expect(file.text).toBe(
      "---\nname: changelog\ndescription: When a release ships.\n---\n\n1. Write it.\n",
    );

    // A lead's import is active, a member's is proposed; names already taken get a number.
    const again = await call("POST", "/api/skills/default/import", "lee", { bundle });
    expect(again.status).toBe(201);
    expect((again.body as { imported: Skill[] }).imported.map((s) => [s.name, s.status])).toEqual([
      ["changelog-2", "active"],
      ["release-notes-2", "active"],
    ]);
    const single = await call("POST", "/api/skills/default/import", "mia", { markdown: file.text });
    expect((single.body as { imported: Skill[] }).imported[0]).toMatchObject({
      name: "changelog-3",
      status: "proposed",
      origin: { kind: "import", from: "SKILL.md" },
    });
    // What a file claims of its status is not taken on trust.
    const claimed = await call("POST", "/api/skills/default/import", "mia", {
      skills: [{ name: "mine", description: "d", body: "b", status: "active" }],
    });
    expect((claimed.body as { imported: Skill[] }).imported[0]?.status).toBe("proposed");
    expect(
      (await call("POST", "/api/skills/default/import", "mia", { markdown: "no" })).status,
    ).toBe(400);
    expect(server.skills.list("default").length).toBe(7);
  });

  it("takes everyone on trust where there is no users.json, and a stranger as a member where there is", async () => {
    const { call } = await setup();
    // `ana` is not in users.json: a member on trust, who proposes and cannot keep.
    const p = await call("POST", "/api/skills/default", "ana", draft);
    expect((p.body as { skill: Skill }).skill.status).toBe("proposed");
    const open_ = start();
    const base = `http://127.0.0.1:${await open_.listen(0)}`;
    const res = await fetch(`${base}/api/skills/default?user=ana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(draft),
    });
    expect(((await res.json()) as { skill: Skill }).skill.status).toBe("active");
  });
});

describe("capture from what worked", () => {
  it("drafts a skill from a plan sent back and then approved, once the session rests", async () => {
    const server = start();
    const sh = await revisedThenApproved(server, "s-plan", "Rate limiter for the API");
    await drafted(server, 1);
    const skill = skillsOf(server)[0] as Skill;
    expect(skill).toMatchObject({
      name: "rate-limiter-api",
      status: "proposed",
      kind: "recipe",
      createdBy: "capture",
      scope: { projectId: null },
      origin: {
        kind: "session",
        projectId: "default",
        sessionId: "s-plan",
        branch: "main",
        directive: "Rate limiter for the API",
        draftedBy: "assembled",
      },
    });
    expect(skill.origin.turn).toBe(sh.session.state().turn);
    expect(skill.origin.corrections).toEqual([
      expect.objectContaining({ kind: "plan.revised", by: "ana", byName: "Ana", text: NOTE }),
    ]);
    // The body is the pieces, laid out: what was told, the plan that passed, how it ended.
    expect(skill.body).toContain(`## Do this\n1. ${NOTE}`);
    expect(skill.body).toContain(
      "## The plan that passed\n1. Write src/rate_limiter_for_the_api.mjs",
    );
    expect(skill.body).toContain("Ana sent the plan back: “Also write `docs/limits.md`");
    expect(skill.description).toContain("Rate limiter for the API");
    // A proposal is told to no agent.
    expect(server.skills.accessFor("default", "default", "x").list()).toEqual([]);

    // Nothing is drafted twice from the same span, however often the session rests again.
    sh.session.note(M, "ana", "thanks");
    await server.skillWatcher.check(
      { orgId: "default", projectId: "default", sessionId: "s-plan", session: sh.session },
      M,
    );
    await settle();
    expect(skillsOf(server).length).toBe(1);
  });

  it("keeps the loop: once kept, the next session anywhere in the workspace follows the skill", async () => {
    const server = start();
    await revisedThenApproved(server, "s-first", "Rate limiter for the API");
    await drafted(server, 1);
    const skill = skillsOf(server)[0] as Skill;
    server.skills.keep("default", skill.id, { id: "lee", name: "Lee" });

    const next = open(server, "s-next", "Uploads", true);
    next.session.directive(M, "ana", { text: "Upload rate limiter with a burst allowance" });
    await next.drive();
    const plan = activePlan(next.session.state());
    expect(plan?.steps.map((s) => s.title)).toContain(
      "Follow the skill rate-limiter-api: Also write `docs/limits.md` with the limits and how to change them",
    );
    next.session.ratePlan(M, "ana", plan?.id ?? "", 5);
    await next.drive();
    expect(Object.keys(next.session.state().workspace)).toContain("docs/limits.md");
    // The reading is recorded: which session, which turn, which agent.
    const used = server.skills.get("default", skill.id) as Skill;
    expect(used.useCount).toBe(2);
    expect(used.uses.map((u) => [u.sessionId, u.turn, u.agent])).toEqual([
      ["s-next", 1, "agent"],
      ["s-next", 2, "agent"],
    ]);
    // It went right the first time, so nothing new is drafted; and the skill covers it anyway.
    await settle();
    expect(skillsOf(server).length).toBe(1);
  });

  it("does not draft where an active skill already covers the directive", async () => {
    const server = start();
    server.skills.create(
      "default",
      { name: "api-rate-limiter", description: "Use for a rate limiter on an API.", body: "1. x" },
      { id: "lee", name: "Lee" },
      "active",
    );
    await revisedThenApproved(
      server,
      "s-covered",
      "Rate limiter for the API",
      "say what the limits are",
    );
    await settle();
    expect(skillsOf(server).map((s) => s.name)).toEqual(["api-rate-limiter"]);
    expect(server.skills.covering("default", "default", "Rate limiter for the API")?.name).toBe(
      "api-rate-limiter",
    );
    expect(server.skills.covering("default", "default", "Fix the login page")).toBeNull();
    // A directive about something else is drafted as usual.
    await revisedThenApproved(
      server,
      "s-other",
      "Invoice export as a spreadsheet",
      "one sheet per month",
    );
    await drafted(server, 2);
  });

  it("drafts from a step denied and then granted", async () => {
    const server = start();
    const sh = open(server, "s-step", "Ship it");
    const pending = () =>
      Object.values(sh.session.state().approvals).find((a) => a.status === "pending");
    sh.session.directive(M, "ana", { text: "Publish the status report and deploy" });
    let run = sh.drive();
    await vi.waitFor(() => expect(pending()).toBeTruthy());
    sh.session.vote(M, "ana", pending()?.id ?? "", "deny", undefined, "Run the smoke check first");
    await run;
    expect(sh.session.state().turns.at(-1)?.reason).toBe("blocked");
    await settle();
    // Denied and not yet retried: nothing ended well, so nothing is drafted.
    expect(skillsOf(server)).toEqual([]);

    sh.session.directive(M, "ana", {
      text: "The smoke check passed; deploy again",
      scope: "release",
    });
    run = sh.drive();
    await vi.waitFor(() => expect(pending()).toBeTruthy());
    sh.session.vote(M, "ana", pending()?.id ?? "", "approve");
    await run;
    await drafted(server, 1);
    const skill = skillsOf(server)[0] as Skill;
    expect(skill.origin.corrections).toEqual([
      expect.objectContaining({
        kind: "step.denied",
        by: "ana",
        text: "Run the smoke check first",
        about: "denied deploy to production",
      }),
    ]);
    expect(skill.body).toContain("1. Run the smoke check first");
    expect(skill.body).toContain("Ana denied deploy to production: “Run the smoke check first”");
  });

  it("drafts from a steer made mid-turn after which the turn ends done", async () => {
    const server = start();
    const sh = open(server, "s-steer", "Notes");
    sh.session.directive(M, "ana", { text: "Publish the release notes and deploy" });
    const run = sh.drive();
    const pending = () =>
      Object.values(sh.session.state().approvals).find((a) => a.status === "pending");
    await vi.waitFor(() => expect(pending()).toBeTruthy());
    // The turn is in flight, held at the gate: this is a person steering mid-turn.
    sh.session.directive(M, "ana", {
      text: "Tag the release as a beta in the notes",
      mode: "constrain",
      scope: "notes",
    });
    sh.session.vote(M, "ana", pending()?.id ?? "", "approve");
    await run;
    await drafted(server, 1);
    const skill = skillsOf(server)[0] as Skill;
    expect(skill.origin.directive).toBe("Publish the release notes and deploy");
    expect(skill.origin.corrections).toEqual([
      expect.objectContaining({ kind: "steered", text: "Tag the release as a beta in the notes" }),
    ]);
    expect(skill.body).toContain("Ana steered mid-turn: “Tag the release as a beta in the notes”");

    // A steer between turns is direction, not a correction of a turn in flight.
    const calm = open(server, "s-calm", "Calm");
    calm.session.directive(M, "ana", { text: "Weekly digest of open invoices" });
    await calm.drive();
    calm.session.directive(M, "ana", { text: "Sort by the amount owed", scope: "order" });
    await calm.drive();
    await settle();
    expect(skillsOf(server).length).toBe(1);
  });

  it("drafts when a person says to remember how to do this", async () => {
    const server = start();
    const sh = open(server, "s-ask", "Digest");
    sh.session.join(M, bo, "contributor");
    sh.session.directive(M, "ana", { text: "Weekly digest of open invoices" });
    await sh.drive();
    await settle();
    expect(skillsOf(server)).toEqual([]);
    sh.session.note(M, "bo", "That went well. Remember how to do this.");
    await drafted(server, 1);
    const skill = skillsOf(server)[0] as Skill;
    expect(skill.name).toBe("weekly-digest-open-invoice");
    expect(skill.origin.corrections).toEqual([
      expect.objectContaining({ kind: "asked", by: "bo", byName: "Bo" }),
    ]);
    expect(skill.body).toContain("Bo asked for this to be kept as a skill.");
    for (const said of ["make this a skill", "Please save that as a skill", "turn it into a skill"])
      expect(ASK_PATTERN.test(said)).toBe(true);
    expect(ASK_PATTERN.test("this needs skill")).toBe(false);
  });

  it("raises a draft once to the project's leads, and settles it when it is kept", async () => {
    const server = start(
      {},
      {
        users: [
          { id: "lee", name: "Lee", teams: [{ teamId: "default", role: "lead" }] },
          { id: "ana", name: "Ana", projects: [{ projectId: "default", role: "member" }] },
        ],
      },
    );
    const base = `http://127.0.0.1:${await server.listen(0)}`;
    // Lee leads the project in its ledger, as joining one of its sessions records.
    server.project("default").project.join("lee", "Lee", "lead");
    await revisedThenApproved(server, "s-raise", "Rate limiter for the API");
    await drafted(server, 1);
    const skill = skillsOf(server)[0] as Skill;
    const mine = server.notifier.list("lee").filter((n) => n.kind === "skill");
    expect(mine).toEqual([
      expect.objectContaining({
        title: "Session s-raise has a skill to keep: rate-limiter-api.",
        route: "#/p/default/s/s-raise",
        tag: `skill:${skill.id}`,
        read: false,
      }),
    ]);
    // A member is not told; the card in the session is theirs.
    expect(server.notifier.list("ana").filter((n) => n.kind === "skill")).toEqual([]);
    const kept = await fetch(`${base}/api/skills/default/${skill.id}/keep?user=lee`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(kept.status).toBe(200);
    expect(server.notifier.list("lee").find((n) => n.kind === "skill")?.read).toBe(true);
  });

  it("keeps drafts automatically only where an admin chose that", async () => {
    const server = start();
    expect(server.skills.autoKeep("default")).toBe(false);
    server.skills.setAutoKeep("default", true);
    await revisedThenApproved(server, "s-auto", "Rate limiter for the API");
    await drafted(server, 1);
    expect(skillsOf(server)[0]).toMatchObject({
      status: "active",
      keptBy: "auto",
      createdBy: "capture",
    });
    expect(server.skills.accessFor("default", "default", "x").list().length).toBe(1);
  });

  it("finds each signal in the log, and none in a session nobody corrected", async () => {
    const server = start();
    const quiet = open(server, "s-quiet", "Quiet", true);
    quiet.session.directive(M, "ana", { text: "Weekly digest of open invoices" });
    await quiet.drive();
    quiet.session.ratePlan(M, "ana", activePlan(quiet.session.state())?.id ?? "", 5);
    await quiet.drive();
    expect(findSpans(quiet.session.events(M), quiet.session.state())).toEqual([]);

    // A plan rated under the bar by one person and over it by another is a correction too.
    const rated = open(server, "s-rated", "Rated", true);
    rated.session.join(M, bo, "contributor");
    rated.session.directive(M, "ana", { text: "Quarterly revenue summary" });
    await rated.drive();
    const plan = activePlan(rated.session.state())?.id ?? "";
    rated.session.ratePlan(M, "bo", plan, 1, "Name the currency in every figure");
    expect(findSpans(rated.session.events(M), rated.session.state())).toEqual([]);
    rated.session.ratePlan(M, "ana", plan, 5);
    const spans = findSpans(rated.session.events(M), rated.session.state());
    expect(spans.map((s) => [s.signal, s.directive, s.corrections[0]?.about])).toEqual([
      ["plan", "Quarterly revenue summary", "rated the plan 1"],
    ]);
  });
});

describe("the draft", () => {
  const material = {
    directive: "Rate limiter for the API",
    corrections: [
      {
        kind: "plan.revised" as const,
        by: "ana",
        byName: "Ana",
        text: NOTE,
        about: "sent the plan back",
        turn: 1,
        seq: 9,
      },
    ],
    plan: ["Write the module", "Write the tests"],
    summary: "plan, module, tests complete.",
    files: ["PLAN.md", "src/limiter.mjs"],
    sessionTitle: "Limiter",
  };
  const answer = [
    "---",
    "name: api-rate-limits",
    "description: Use when a service needs a rate limiter.",
    "---",
    "",
    "1. Write `docs/limits.md` first.",
  ].join("\n");

  it("is assembled the same way every time, and bounded when a model is asked", () => {
    expect(assembleDraft(material)).toEqual(assembleDraft(material));
    expect(assembleDraft({ ...material, corrections: [], plan: [] }).body).toContain(
      "1. Work the way the session this was drawn from did",
    );
    const long = draftPrompt({ ...material, directive: "x".repeat(50_000) });
    expect(long.length).toBeLessThan(4000);
    expect(long).toContain("sent the plan back: Also write");
    // The question names no person: who corrected is not sent.
    expect(long).not.toContain("Ana");
    expect(parseDraft(`\`\`\`markdown\n${answer}\n\`\`\``)?.name).toBe("api-rate-limits");
    expect(parseDraft("Sure! Here is a skill.")).toBeNull();
  });

  it("is written by the workspace's own model on the workspace's own key", async () => {
    const asked: { key: string; system: string | undefined; prompt: string; tools: number }[] = [];
    const server = start({
      keysSecret: "a-test-secret-of-enough-length",
      envKey: false,
      offline: () => false,
      buildKeyed: (key, id) => ({
        name: id,
        async complete(req: ModelRequest): Promise<ModelResponse> {
          if (req.system) {
            asked.push({
              key,
              system: req.system,
              prompt: req.intentText,
              tools: req.tools.length,
            });
            return {
              text: answer,
              toolCalls: [],
              done: true,
              usage: { input: 700, output: 90, cacheRead: 0, cacheWrite: 0 },
            };
          }
          return new ScriptedModel().complete(req);
        },
      }),
    });
    server.vault.set("default", "sk-ant-api03-WORKSPACEWORKSPACEWORKSPACE-key", { userId: "ana" });
    await revisedThenApproved(server, "s-keyed", "Rate limiter for the API");
    await drafted(server, 1);
    expect(asked).toEqual([
      {
        key: "sk-ant-api03-WORKSPACEWORKSPACEWORKSPACE-key",
        system: SKILL_DRAFT_SYSTEM,
        prompt: expect.stringContaining("DIRECTIVE\nRate limiter for the API"),
        tools: 0,
      },
    ]);
    expect(skillsOf(server)[0]).toMatchObject({
      name: "api-rate-limits",
      description: "Use when a service needs a rate limiter.",
      body: "1. Write `docs/limits.md` first.",
      status: "proposed",
      origin: { draftedBy: "model", tokens: 790 },
    });
  });

  it("is never written on a key of the server's: without a workspace key it is assembled", async () => {
    const calls: ModelRequest[] = [];
    // The server's own model (what `henosis serve` runs on its owner's key).
    const own: Model = {
      name: "the-server-owners-model",
      async complete(req) {
        calls.push(req);
        return new ScriptedModel().complete(req);
      },
    };
    const server = start({
      model: own,
      keysSecret: "a-test-secret-of-enough-length",
      offline: () => false,
    });
    await revisedThenApproved(server, "s-own", "Rate limiter for the API");
    await drafted(server, 1);
    expect(skillsOf(server)[0]?.origin.draftedBy).toBe("assembled");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((r) => r.system !== undefined)).toBe(false);
  });

  it("falls back to the assembled draft when the model's answer is not a SKILL.md", async () => {
    const server = start({
      keysSecret: "a-test-secret-of-enough-length",
      envKey: false,
      offline: () => false,
      buildKeyed: (_key, id) => ({
        name: id,
        async complete(req: ModelRequest): Promise<ModelResponse> {
          if (req.system) return { text: "I cannot write that.", toolCalls: [], done: true };
          return new ScriptedModel().complete(req);
        },
      }),
    });
    server.vault.set("default", "sk-ant-api03-WORKSPACEWORKSPACEWORKSPACE-key", { userId: "ana" });
    await revisedThenApproved(server, "s-bad", "Rate limiter for the API");
    await drafted(server, 1);
    expect(skillsOf(server)[0]).toMatchObject({
      name: "rate-limiter-api",
      origin: { draftedBy: "assembled" },
    });
  });
});

describe("learning from a good prompt", () => {
  const offerOf = (sh: SessionHost) => promptOffer(sh.session.events(M), sh.session.state());

  it("offers a prompt that was approved first time with a high rating and no correction", async () => {
    const server = start();
    const base = `http://127.0.0.1:${await server.listen(0)}`;
    const good = open(server, "s-good", "Digest", true);
    good.session.directive(M, "ana", {
      text: "Weekly digest of open invoices, grouped by customer",
    });
    await good.drive();
    expect(offerOf(good)).toBeNull();
    good.session.ratePlan(M, "ana", activePlan(good.session.state())?.id ?? "", 5);
    await good.drive();
    expect(offerOf(good)).toMatchObject({
      directive: "Weekly digest of open invoices, grouped by customer",
      by: "ana",
      rating: 5,
    });

    // The session says so, and saving it keeps the directive as a skill of kind prompt.
    const view = async () =>
      (await (await fetch(`${base}/api/skills/default/session/s-good?user=ana`)).json()) as {
        offer: { directive: string } | null;
        prompts: { name: string; body: string }[];
      };
    expect((await view()).offer?.directive).toContain("Weekly digest");
    const saved = await fetch(`${base}/api/skills/default/session/s-good/prompt?user=ana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Weekly digest" }),
    });
    expect(saved.status).toBe(201);
    expect(((await saved.json()) as { skill: Skill }).skill).toMatchObject({
      name: "weekly-digest",
      kind: "prompt",
      status: "active",
      body: "Weekly digest of open invoices, grouped by customer",
      origin: { kind: "prompt", sessionId: "s-good", rating: 5 },
    });
    // Offered once: it is kept now, and the composer's picker has it.
    const after = await view();
    expect(after.offer).toBeNull();
    expect(after.prompts).toEqual([
      expect.objectContaining({
        name: "weekly-digest",
        body: expect.stringContaining("Weekly digest"),
      }),
    ]);
    const twice = await fetch(`${base}/api/skills/default/session/s-good/prompt?user=ana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(twice.status).toBe(409);
    // A prompt is for people to start from: no agent is told of it.
    expect(server.skills.accessFor("default", "default", "x").list()).toEqual([]);
  });

  it("offers nothing after a correction, a low rating or a rating that is not high", async () => {
    const server = start();
    const revised = await revisedThenApproved(server, "s-rev", "Rate limiter for the API");
    expect(offerOf(revised)).toBeNull();

    const fair = open(server, "s-fair", "Fair", true);
    fair.session.directive(M, "ana", { text: "Monthly churn figures by plan" });
    await fair.drive();
    fair.session.ratePlan(M, "ana", activePlan(fair.session.state())?.id ?? "", 3);
    await fair.drive();
    expect(fair.session.state().turns.at(-1)?.summary).toMatch(/^DONE /);
    expect(offerOf(fair)).toBeNull();

    const steered = open(server, "s-two", "Two", true);
    steered.session.directive(M, "ana", { text: "Archive closed tickets older than a year" });
    await steered.drive();
    steered.session.ratePlan(M, "ana", activePlan(steered.session.state())?.id ?? "", 5);
    await steered.drive();
    expect(offerOf(steered)).not.toBeNull();
    steered.session.directive(M, "ana", { text: "Keep the attachments", mode: "constrain" });
    await steered.drive();
    expect(offerOf(steered)).toBeNull();

    // Nobody rated anything: approved, perhaps, but not with a high rating.
    const plain = open(server, "s-plain", "Plain");
    plain.session.directive(M, "ana", { text: "Summarise the onboarding survey" });
    await plain.drive();
    expect(offerOf(plain)).toBeNull();
  });
});
