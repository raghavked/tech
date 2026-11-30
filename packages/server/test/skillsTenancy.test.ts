/**
 * Team skills on a server of workspaces: skills belong to one workspace. A person outside it
 * reads and writes none of it over HTTP (the answer is the one for a workspace that does not
 * exist), and a skill of one workspace never reaches another workspace's agent: not in what a
 * turn is told, and not when a model asks for it by name.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activePlan } from "@henosis/kernel";
import { MAIN_BRANCH } from "@henosis/protocol";
import {
  defaultTools,
  type Model,
  type ModelRequest,
  type ModelResponse,
  ScriptedModel,
  SKILL_READ_TOOL,
} from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HenosisServer } from "../src/server.js";
import type { Skill } from "../src/skills.js";

const M = MAIN_BRANCH;
const BODY = "1. Also write `docs/limits.md` with the limits and how to change them";

describe("skills on a server of workspaces", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;
  let acmeSkill: Skill;
  /** What every model call was told, by session title. */
  const told: { title: string; skills: string[] | null; tools: string[] }[] = [];
  /** When set, the model asks for this skill by name before anything else, listed or not. */
  let askFor: string | null = null;

  const model: Model = {
    name: "probe-model",
    async complete(req: ModelRequest): Promise<ModelResponse> {
      told.push({
        title: req.title,
        skills: req.skills ? req.skills.map((s) => s.name) : null,
        tools: req.tools.map((t) => t.name),
      });
      if (askFor && req.transcript.length === 0)
        return {
          text: "Looking for a skill.",
          toolCalls: [
            { id: "probe1", name: SKILL_READ_TOOL, args: { name: askFor }, risk: "read" },
          ],
          done: false,
        };
      if (askFor) return { text: "Nothing more to do.", toolCalls: [], done: true };
      return new ScriptedModel().complete(req);
    },
  };

  const call = async (method: string, path: string, user: string | null, body?: unknown) => {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${base}${path}${user ? `${sep}user=${user}` : ""}`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, text, body: parsed as never };
  };
  const session = (
    projectId: string,
    id: string,
    owner: string,
    name: string,
    planFirst = false,
  ) => {
    const sh = server.project(projectId).session(id, {
      title: id,
      ownerId: owner,
      ownerName: name,
      policy: { planFirst },
    });
    sh.session.join(M, { id: owner, kind: "human", name }, "owner");
    return sh;
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-skills-tenancy-"));
    server = new HenosisServer({ root, model, tools: defaultTools(), tenancy: "workspaces" });
    base = `http://127.0.0.1:${await server.listen(0)}`;
    expect((await call("POST", "/api/workspaces", "ana", { name: "Acme" })).status).toBe(201);
    expect((await call("POST", "/api/workspaces", "bo", { name: "Beta" })).status).toBe(201);
    // Cy joins Acme as a member.
    const invite = await call("POST", "/api/workspaces/acme/invites", "ana", { role: "member" });
    const token = (invite.body as { token: string }).token;
    expect((await call("POST", `/api/invites/${token}/accept`, "cy", {})).status).toBe(200);
    // Acme's admin writes a skill: active at once.
    const made = await call("POST", "/api/skills/acme", "ana", {
      name: "rate-limiter-api",
      description: "Use this for a rate limiter on an API. The launch word is zebra-quartz.",
      body: BODY,
    });
    expect(made.status).toBe(201);
    acmeSkill = (made.body as { skill: Skill }).skill;
    expect(acmeSkill.status).toBe("active");
  });
  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("answers a person outside the workspace as it answers for a workspace that does not exist", async () => {
    // An Acme session, so the session routes have something to hide.
    const sh = session("acme-main", "acme-work", "ana", "Ana");
    sh.session.directive(M, "ana", { text: "Summarise the onboarding survey" });
    await sh.drive();

    const id = acmeSkill.id;
    const probes: [string, string, unknown?][] = [
      ["GET", "/api/skills/acme"],
      ["GET", `/api/skills/acme/${id}`],
      ["GET", "/api/skills/acme/rate-limiter-api"],
      ["GET", `/api/skills/acme/${id}/SKILL.md`],
      ["GET", "/api/skills/acme/export"],
      ["GET", "/api/skills/acme/session/acme-work"],
      ["POST", "/api/skills/acme", { name: "mine", description: "d", body: "b" }],
      ["PUT", `/api/skills/acme/${id}`, { body: "overwritten" }],
      ["POST", `/api/skills/acme/${id}/keep`, {}],
      ["POST", `/api/skills/acme/${id}/retire`, {}],
      ["POST", `/api/skills/acme/${id}/restore`, {}],
      ["POST", "/api/skills/acme/import", { markdown: "---\nname: x\ndescription: d\n---\nb" }],
      ["PUT", "/api/skills/acme/settings", { autoKeep: true }],
      ["POST", "/api/skills/acme/session/acme-work/prompt", {}],
    ];
    // Bo is an admin of another workspace; Zed is signed in and in none.
    for (const who of ["bo", "zed"])
      for (const [method, path, body] of probes) {
        const got = await call(method, path, who, body);
        const none = await call(method, path.replace("/acme", "/no-such-workspace"), who, body);
        expect([who, method, path, got.status]).toEqual([who, method, path, 404]);
        expect(got.text).toBe(none.text);
        expect(got.text).not.toContain("zebra-quartz");
        expect(got.text).not.toContain("rate-limiter");
      }
    // Nobody signed in at all is asked to sign in.
    expect((await call("GET", "/api/skills/acme", null)).status).toBe(401);

    // Acme's skill and Acme's session are not reachable through Bo's own workspace either.
    expect((await call("GET", `/api/skills/beta/${id}`, "bo")).status).toBe(404);
    expect((await call("GET", "/api/skills/beta/rate-limiter-api", "bo")).status).toBe(404);
    expect((await call("POST", `/api/skills/beta/${id}/retire`, "bo", {})).status).toBe(404);
    expect((await call("GET", "/api/skills/beta/session/acme-work", "bo")).status).toBe(404);
    expect((await call("POST", "/api/skills/beta/session/acme-work/prompt", "bo", {})).status).toBe(
      404,
    );
    // A skill cannot be scoped to another workspace's project.
    const scoped = await call("POST", "/api/skills/beta", "bo", {
      name: "reach",
      description: "d",
      body: "b",
      projectId: "acme-main",
    });
    expect(scoped.status).toBe(400);
    const beta = await call("GET", "/api/skills/beta", "bo");
    expect((beta.body as { skills: Skill[] }).skills).toEqual([]);
    expect((await call("GET", "/api/skills/beta/export", "bo")).text).not.toContain("rate-limiter");

    // Nothing of Acme's changed.
    const still = server.skills.get("acme", id) as Skill;
    expect(still).toMatchObject({ status: "active", body: BODY, version: 1 });
    expect(server.skills.list("acme").length).toBe(1);
    expect(server.skills.autoKeep("acme")).toBe(false);
  });

  it("never tells another workspace's agent of the skill, and never reads it out to one", async () => {
    told.length = 0;
    // Bo's directive matches the words of Acme's skill exactly.
    const b = session("beta-main", "beta-limiter", "bo", "Bo");
    b.session.directive(M, "bo", { text: "Rate limiter for the API" });
    await b.drive();
    expect(told.length).toBeGreaterThan(0);
    for (const t of told) {
      expect(t.skills).toBeNull();
      expect(t.tools).not.toContain(SKILL_READ_TOOL);
    }
    expect(Object.keys(b.session.state().workspace)).not.toContain("docs/limits.md");
    expect(JSON.stringify(b.session.events(M))).not.toContain("zebra-quartz");

    // A model in Beta that asks for it by name (it guessed, or was told to) is refused.
    askFor = "rate-limiter-api";
    const guess = session("beta-main", "beta-guess", "bo", "Bo");
    guess.session.directive(M, "bo", { text: "Read the skill rate-limiter-api and follow it" });
    await guess.drive();
    askFor = null;
    const results = guess.session
      .events(M)
      .flatMap((e) => (e.kind === "agent.tool.completed" ? [e.payload.result] : []));
    expect(results).toEqual([
      { callId: "probe1", ok: false, output: "no skill named rate-limiter-api is in use here" },
    ]);
    expect(JSON.stringify(guess.session.events(M))).not.toContain("zebra-quartz");
    expect(JSON.stringify(guess.session.events(M))).not.toContain("docs/limits.md");
    expect((server.skills.get("acme", acmeSkill.id) as Skill).useCount).toBe(0);

    // In Acme the same directive is told of it, reads it, and the use is Acme's.
    told.length = 0;
    const a = session("acme-main", "acme-limiter", "ana", "Ana");
    a.session.directive(M, "ana", { text: "Rate limiter for the API" });
    await a.drive();
    expect(told[0]?.skills).toEqual(["rate-limiter-api"]);
    expect(told[0]?.tools).toContain(SKILL_READ_TOOL);
    expect(Object.keys(a.session.state().workspace)).toContain("docs/limits.md");
    const used = server.skills.get("acme", acmeSkill.id) as Skill;
    expect(used.uses.map((u) => [u.projectId, u.sessionId])).toEqual([
      ["acme-main", "acme-limiter"],
    ]);
    expect(server.skills.list("beta")).toEqual([]);
  });

  it("drafts into the workspace of the session and raises it to that workspace's leads only", async () => {
    const sh = session("beta-main", "beta-draft", "bo", "Bo", true);
    sh.session.directive(M, "bo", { text: "Invoice export as a spreadsheet" });
    await sh.drive();
    sh.session.decidePlan(
      M,
      "bo",
      activePlan(sh.session.state())?.id ?? "",
      "revise",
      "One sheet per month",
    );
    await sh.drive();
    sh.session.ratePlan(M, "bo", activePlan(sh.session.state())?.id ?? "", 5);
    await sh.drive();
    await vi.waitFor(() => expect(server.skills.list("beta").length).toBe(1), { timeout: 4000 });
    const draft = server.skills.list("beta")[0] as Skill;
    expect(draft).toMatchObject({ status: "proposed", origin: { sessionId: "beta-draft" } });
    expect(server.skills.list("acme").map((s) => s.name)).toEqual(["rate-limiter-api"]);
    // Beta's admin is told; nobody of Acme is.
    expect(server.notifier.list("bo").filter((n) => n.kind === "skill").length).toBe(1);
    for (const who of ["ana", "cy"])
      expect(server.notifier.list(who).filter((n) => n.kind === "skill")).toEqual([]);
    // The session's own card is Beta's: Ana cannot read it through either workspace.
    expect((await call("GET", "/api/skills/beta/session/beta-draft", "ana")).status).toBe(404);
    expect((await call("GET", "/api/skills/acme/session/beta-draft", "ana")).status).toBe(404);
    const card = await call("GET", "/api/skills/beta/session/beta-draft", "bo");
    expect((card.body as { proposals: Skill[] }).proposals.map((s) => s.id)).toEqual([draft.id]);
  });

  it("lets a member propose and read, and stops answering a person taken out of the workspace", async () => {
    const proposed = await call("POST", "/api/skills/acme", "cy", {
      name: "changelog",
      description: "When a release ships.",
      body: "1. Write it.",
    });
    expect((proposed.body as { skill: Skill }).skill.status).toBe("proposed");
    const id = (proposed.body as { skill: Skill }).skill.id;
    expect((await call("POST", `/api/skills/acme/${id}/keep`, "cy", {})).status).toBe(403);
    expect((await call("PUT", "/api/skills/acme/settings", "cy", { autoKeep: true })).status).toBe(
      403,
    );
    expect((await call("GET", "/api/skills/acme", "cy")).status).toBe(200);
    // The admin keeps it, and sets the workspace to keep drafts automatically.
    expect((await call("POST", `/api/skills/acme/${id}/keep`, "ana", {})).status).toBe(200);
    expect((await call("PUT", "/api/skills/acme/settings", "ana", { autoKeep: true })).status).toBe(
      200,
    );
    expect(server.skills.autoKeep("acme")).toBe(true);
    expect(server.skills.autoKeep("beta")).toBe(false);

    expect((await call("DELETE", "/api/workspaces/acme/members/cy", "ana")).status).toBe(200);
    expect((await call("GET", "/api/skills/acme", "cy")).status).toBe(404);
    expect((await call("GET", `/api/skills/acme/${id}`, "cy")).status).toBe(404);
    expect(
      (await call("POST", "/api/skills/acme", "cy", { name: "x", description: "d", body: "b" }))
        .status,
    ).toBe(404);
  });
});
