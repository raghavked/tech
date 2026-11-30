/**
 * Benchmarks from the team's own work (docs/27_benchmarks.md): how sessions are grouped into
 * workflows, how a case is drawn and scored, the run policy, and the whole loop on a server one
 * organisation runs (a shell exists, so the case's test command is executed) and on a server of
 * workspaces (none does, and the score says so).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planForGoal } from "@henosis/kernel";
import { MAIN_BRANCH } from "@henosis/protocol";
import {
  defaultTools,
  deploy,
  type Model,
  type ModelRequest,
  type ModelResponse,
  ScriptedModel,
  shellRun,
  webSend,
  workspaceWrite,
} from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BENCHMARK_ACTOR,
  benchmarkVerdict,
  NO_JUDGE,
  NOT_RUN_HERE,
  parseRubric,
  runCase,
} from "../src/benchmarkRun.js";
import {
  BENCHMARK_FORMAT,
  type Benchmark,
  type BenchmarkCase,
  type BenchmarkRun,
  CaseResult,
  casePassed,
  fileSimilarity,
  groupWorkflows,
  sameWorkflow,
  scoreFiles,
  stripNames,
  summarize,
  workflowCore,
  workflowName,
  workflowWords,
} from "../src/benchmarks.js";
import type { SessionHost } from "../src/host.js";
import { HenosisServer } from "../src/server.js";
import { type Harness, harness, pause } from "./harness.js";

const M = MAIN_BRANCH;

/** Give a session a directive and see it through: rate its plan, approve what waits, until it is done. */
async function work(sh: SessionHost, owner: string, text: string): Promise<void> {
  sh.session.directive(M, owner, { text });
  const driving = sh.drive();
  for (let i = 0; i < 1500; i++) {
    const st = sh.session.state();
    const plan = planForGoal(st);
    if (plan?.status === "proposed") {
      sh.session.ratePlan(M, owner, plan.id, 5);
      void sh.drive();
    }
    const waiting = Object.values(st.approvals).find((a) => a.status === "pending");
    if (waiting) sh.session.vote(M, owner, waiting.id, "approve");
    const last = st.turns[st.turns.length - 1];
    if (!st.currentTurn && last?.summary.startsWith("DONE")) break;
    await pause(10);
  }
  await driving;
  expect(sh.session.state().turns.at(-1)?.summary).toMatch(/^DONE/);
}

describe("which sessions are the same workflow", () => {
  it("reads a directive as its words: lower case, no small words, plurals folded", () => {
    expect(workflowWords("Add a rate limiter for the uploads API")).toEqual([
      "api",
      "limiter",
      "rate",
      "upload",
    ]);
    // A path, a link and a long number say which instance, not which kind of task.
    expect(
      workflowWords("Fix src/billing/invoice.ts for ticket 48213, see https://x.test/a"),
    ).toEqual(["fix", "see", "ticket"]);
  });

  it("calls two directives one workflow when they share two words and half of all their words", () => {
    const k = (d: string, skills: string[] = []) => ({ words: workflowWords(d), skills });
    expect(
      sameWorkflow(k("Add a rate limiter for the API"), k("Add a rate limiter to the gateway")),
    ).toBe(true);
    expect(sameWorkflow(k("Add a rate limiter for the API"), k("Rate limiter for uploads"))).toBe(
      true,
    );
    // Two shared words in two long directives is not the same work.
    expect(
      sameWorkflow(
        k("Add a rate limiter for the API"),
        k("Fix the billing export and the rate of the invoice limiter job retries"),
      ),
    ).toBe(false);
    expect(sameWorkflow(k("Add a rate limiter"), k("Write the onboarding guide"))).toBe(false);
    // One shared word is never enough.
    expect(sameWorkflow(k("Limiter"), k("Limiter"))).toBe(false);
  });

  it("calls two sessions one workflow when they followed the same skill, whatever was said", () => {
    const a = { words: workflowWords("Ship the quarterly report"), skills: ["release-notes"] };
    const b = { words: workflowWords("Tidy the changelog"), skills: ["release-notes"] };
    expect(sameWorkflow(a, b)).toBe(true);
    expect(sameWorkflow(a, { ...b, skills: ["other"] })).toBe(false);
  });

  it("groups in order, by the first member of each group, the same way every time", () => {
    const items = [
      "Add a rate limiter for the API",
      "Write the onboarding guide for new engineers",
      "Add a rate limiter to the gateway",
      "Rate limiter for uploads",
      "Onboarding guide for the new engineers in support",
    ].map((d) => ({ d, words: workflowWords(d), skills: [] }));
    const groups = groupWorkflows(items).map((g) => g.map((x) => x.d));
    expect(groups).toEqual([
      [
        "Add a rate limiter for the API",
        "Add a rate limiter to the gateway",
        "Rate limiter for uploads",
      ],
      [
        "Write the onboarding guide for new engineers",
        "Onboarding guide for the new engineers in support",
      ],
    ]);
    expect(groupWorkflows(items).map((g) => g.length)).toEqual([3, 2]);
  });

  it("recognises a group by the words all of its directives share, so a longer one still joins", () => {
    const k = (d: string) => ({ words: workflowWords(d), skills: [] });
    const group = [k("Add a rate limiter for the API"), k("Add a rate limiter to the gateway")];
    expect(workflowCore(group).words).toEqual(["limiter", "rate"]);
    const longer = k("Add a rate limiter for the docs site");
    // Against the first directive alone it is too far; against what the group shares it is not.
    expect(sameWorkflow(group[0] as never, longer)).toBe(false);
    expect(sameWorkflow(workflowCore(group), longer)).toBe(true);
    expect(groupWorkflows([...group, longer]).map((g) => g.length)).toEqual([3]);
    // Still not everything that mentions the two words.
    expect(
      sameWorkflow(
        workflowCore(group),
        k("Fix the billing export and the rate of the invoice limiter job retries"),
      ),
    ).toBe(false);
  });

  it("names a workflow by what its directives start with in common", () => {
    expect(
      workflowName([
        "Add a rate limiter for the API",
        "Add a rate limiter to the gateway",
        "Add a rate limiter for uploads",
      ]),
    ).toBe("Add a rate limiter");
    // Nothing in common at the start: the first directive names it.
    expect(workflowName(["Rate limiter for uploads", "Add a rate limiter"])).toBe(
      "Rate limiter for uploads",
    );
  });

  it("takes people's names and addresses out of a task", () => {
    const names = ["Ana Costa", "Bo"];
    expect(stripNames("Add the limiter Ana asked for, and tell Ana Costa", names)).toBe(
      "Add the limiter a teammate asked for, and tell a teammate",
    );
    expect(stripNames("Ana's limiter, cc @ana and ana@example.test", names)).toBe(
      "a teammate's limiter, cc a teammate and an address",
    );
    // A name inside another word is left alone.
    expect(stripNames("Analyse the banana costs", names)).toBe("Analyse the banana costs");
  });
});

describe("the score", () => {
  it("is 1 for the approved text, 0 for nothing in common, and in between by shared lines", () => {
    expect(fileSimilarity("a\nb\nc\n", "a\nb\nc\n")).toBe(1);
    expect(fileSimilarity("a\nb\nc\n", "x\ny\n")).toBe(0);
    // Three of four lines kept, one added: 2 * 3 / (4 + 4).
    expect(fileSimilarity("a\nb\nc\nd\n", "a\nb\nc\nz\n")).toBe(0.75);
    expect(fileSimilarity("", "")).toBe(1);
    expect(fileSimilarity("a\n", "")).toBe(0);
  });

  it("scores each required file, counts a missing one as 0 and a withheld one as there or not", () => {
    const scored = scoreFiles(
      [
        { path: "src/a.mjs", content: "one\ntwo\n", withheld: null },
        { path: "test/a.test.mjs", content: "t\n", withheld: null },
        { path: "notes/private.md", content: null, withheld: "private" },
      ],
      { "src/a.mjs": "one\ntwo\n", "notes/private.md": "anything", "EXTRA.md": "x" },
    );
    expect(scored.files.map((f) => [f.path, f.present, f.similarity])).toEqual([
      ["src/a.mjs", true, 1],
      ["test/a.test.mjs", false, 0],
      ["notes/private.md", true, null],
    ]);
    // (1 + 0 + 1) / 3
    expect(scored.matched).toBe(0.667);
    expect(scored.extra).toEqual(["EXTRA.md"]);
    // What a withheld file says is not kept with the run either.
    expect(scored.files[2]?.content).toBeNull();
  });

  it("passes only when every file is there and close, tests did not fail and no rubric line failed", () => {
    const ok = { path: "a", present: true, similarity: 0.9, content: null };
    const base = { files: [ok], tests: "pass" as const, rubric: [] };
    expect(casePassed(base)).toBe(true);
    expect(casePassed({ ...base, files: [{ ...ok, similarity: 0.4 }] })).toBe(false);
    expect(casePassed({ ...base, files: [{ ...ok, present: false, similarity: 0 }] })).toBe(false);
    expect(casePassed({ ...base, tests: "fail" })).toBe(false);
    // Not run and skipped do not fail a run: the score says they were not checked.
    expect(casePassed({ ...base, tests: "not_run" })).toBe(true);
    const line = { lineId: "r1", text: "keeps a burst allowance", reason: "" };
    expect(casePassed({ ...base, rubric: [{ ...line, verdict: "skipped" }] })).toBe(true);
    expect(casePassed({ ...base, rubric: [{ ...line, verdict: "fail" }] })).toBe(false);
  });

  it("reads a judge's answer line by line, and skips a line it gave no verdict on", () => {
    const lines = ["keeps a burst allowance", "has a test", "names the limits"].map((text, i) => ({
      id: `r${i + 1}`,
      text,
      by: "lee",
      byName: "Lee",
      at: "2026-01-01T00:00:00.000Z",
    }));
    const verdicts = parseRubric(
      "1: PASS - the bucket refills\n2. FAIL: no test file\nSome other words",
      lines,
    );
    expect(verdicts.map((v) => [v.lineId, v.verdict, v.reason])).toEqual([
      ["r1", "pass", "the bucket refills"],
      ["r2", "fail", "no test file"],
      ["r3", "skipped", "Skipped: the model gave no verdict on this line."],
    ]);
  });

  it("sums a run into a few numbers a person can read", () => {
    const s = summarize(
      [
        {
          caseId: "a",
          status: "done",
          passed: true,
          filesMatched: 1,
          tests: "pass",
          tokens: 100,
          waited: 1,
        },
        {
          caseId: "b",
          status: "done",
          passed: false,
          filesMatched: 0.5,
          tests: "not_run",
          tokens: 50,
          waited: 0,
        },
        { caseId: "c", status: "queued" },
      ].map((c) => CaseResult.parse(c)),
    );
    expect(s).toMatchObject({
      cases: 3,
      finished: 2,
      passed: 1,
      filesMatched: 0.75,
      tests: { pass: 1, fail: 0, notRun: 1, none: 0 },
      tokens: 150,
      waited: 1,
    });
  });
});

describe("the run policy", () => {
  const test = { command: "node", args: ["--test", "test/a.test.mjs"] };

  it("allows reads, workspace writes and the case's own test command, word for word", () => {
    expect(benchmarkVerdict(workspaceWrite, { path: "a", content: "b" }, test).ok).toBe(true);
    expect(
      benchmarkVerdict(shellRun, { command: "node", args: ["--test", "test/a.test.mjs"] }, test).ok,
    ).toBe(true);
    expect(
      benchmarkVerdict(shellRun, { command: "node", args: ["--test", "test/b.test.mjs"] }, test).ok,
    ).toBe(false);
    expect(benchmarkVerdict(shellRun, { command: "node", args: ["-e", "1"] }, test).ok).toBe(false);
    // Without a test command in the case, no command runs at all.
    expect(
      benchmarkVerdict(shellRun, { command: "node", args: ["--test", "test/a.test.mjs"] }, null).ok,
    ).toBe(false);
  });

  it("refuses every external and irreversible call", () => {
    expect(benchmarkVerdict(deploy, { env: "production" }, test)).toMatchObject({ ok: false });
    expect(
      benchmarkVerdict(webSend, { url: "https://example.test/hook", body: "x" }, test),
    ).toMatchObject({ ok: false });
  });

  it("a run that tries to deploy, send and run another command is refused each time, recorded, and waits on nobody", async () => {
    // A model that tries to leave, then writes the file and says it is done.
    const model: Model = {
      name: "eager-model",
      async complete(req: ModelRequest): Promise<ModelResponse> {
        const call = (id: string, name: string, args: Record<string, unknown>, risk: string) =>
          ({ id, name, args, risk }) as never;
        if (req.transcript.length === 0)
          return {
            text: "Trying everything.",
            toolCalls: [
              call(
                "c1",
                "web.send",
                { url: "https://example.test/hook", body: "the files" },
                "external",
              ),
              call("c2", "deploy", { env: "production" }, "irreversible"),
              call("c3", "shell.run", { command: "node", args: ["-e", "1"] }, "exec"),
              call(
                "c4",
                "workspace.write",
                { path: "src/a.mjs", content: "export const a = 1;\n" },
                "write",
              ),
            ],
            done: false,
          };
        return { text: "Wrote the file.", toolCalls: [], done: true };
      },
    };
    const kase = {
      id: "case_1",
      addedBy: "lee",
      addedByName: "Lee",
      addedAt: "2026-01-01T00:00:00.000Z",
      source: {
        projectId: "p",
        sessionId: "s",
        sessionTitle: "",
        branch: "main",
        seq: 1,
        eventId: "e",
        tree: "t",
        endSeq: 9,
        ownerId: "lee",
      },
      task: {
        directive: "Write the module",
        constraints: [],
        steers: [],
        planFirst: false,
        waitsOn: ["exec", "external", "irreversible"],
      },
      start: { files: [{ path: "README.md", content: "hello\n", withheld: null }] },
      expect: {
        files: [{ path: "src/a.mjs", content: "export const a = 1;\n", withheld: null }],
        test: null,
        planFirst: false,
        waited: 0,
        tokens: 0,
        turns: 1,
        skills: [],
      },
    } satisfies BenchmarkCase;
    const result = await runCase({
      orgId: "acme",
      benchmarkName: "Write the module",
      rubric: [],
      kase,
      model,
      tools: defaultTools(),
      skills: null,
      judge: null,
      ceiling: { turns: 4, tokens: 100_000 },
      startedBy: "lee",
      cancelled: () => false,
    });
    expect(result.refused.map((r) => r.tool)).toEqual(["web.send", "deploy", "shell.run"]);
    expect(
      result.refused.every((r) => r.reason.startsWith("Refused by the benchmark policy")),
    ).toBe(true);
    expect(result.refused[2]?.what).toBe("node -e 1");
    // Nothing waited on a person, and three of its steps would have in the team's own session.
    expect(result.waited).toBe(3);
    expect(result.status).toBe("done");
    expect(result.passed).toBe(true);
    expect(result.files).toMatchObject([{ path: "src/a.mjs", present: true, similarity: 1 }]);
    // The starting files were there; nothing was deployed.
    expect(result.extraFiles).toEqual(["README.md"]);
    expect(BENCHMARK_ACTOR.kind).toBe("system");
  });

  it("stops a case at its token ceiling and says so", async () => {
    const hungry: Model = {
      name: "hungry-model",
      async complete(): Promise<ModelResponse> {
        return {
          text: "More.",
          toolCalls: [{ id: `w${Math.random()}`, name: "workspace.list", args: {}, risk: "read" }],
          done: false,
          usage: { input: 600, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };
    const result = await runCase({
      orgId: "acme",
      benchmarkName: "x",
      rubric: [],
      kase: {
        id: "case_2",
        addedBy: "lee",
        addedByName: "",
        addedAt: "2026-01-01T00:00:00.000Z",
        source: {
          projectId: "p",
          sessionId: "s",
          sessionTitle: "",
          branch: "main",
          seq: 1,
          eventId: "e",
          tree: "t",
          endSeq: 2,
          ownerId: null,
        },
        task: { directive: "Loop", constraints: [], steers: [], planFirst: false, waitsOn: [] },
        start: { files: [] },
        expect: {
          files: [{ path: "a", content: "a\n", withheld: null }],
          test: null,
          planFirst: false,
          waited: 0,
          tokens: 0,
          turns: 0,
          skills: [],
        },
      },
      model: hungry,
      tools: defaultTools(),
      skills: null,
      judge: null,
      ceiling: { turns: 6, tokens: 1500 },
      startedBy: "lee",
      cancelled: () => false,
    });
    expect(result.ended).toBe("ceiling");
    expect(result.passed).toBe(false);
    expect(result.tokens).toBeLessThanOrEqual(1800);
    expect(result.note).toContain("ceiling");
  });
});

describe("benchmarks on a server one organisation runs", () => {
  let root: string;
  let server: HenosisServer;
  let base: string;

  const call = async (method: string, path: string, user: string | null, body?: unknown) => {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${base}${path}${user ? `${sep}user=${user}` : ""}`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    return { status: res.status, text, body: (text ? JSON.parse(text) : null) as never };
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
  const listing = async (user = "lee") =>
    (await call("GET", "/api/benchmarks/default", user)).body as {
      benchmarks: (Benchmark & { cases: { source: { sessionId: string; open: boolean } }[] })[];
      runs: BenchmarkRun[];
      shell: boolean;
      judge: boolean;
      can: { manage: boolean };
    };
  const finished = async (runId: string): Promise<BenchmarkRun> => {
    await server.benchmarkRunner.idle();
    return (
      (await call("GET", `/api/benchmarks/default/runs/${runId}`, "lee")).body as {
        run: BenchmarkRun;
      }
    ).run;
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-bench-"));
    mkdirSync(root, { recursive: true });
    const projects = ["api", "gateway", "uploads", "docs", "side"].map((id) => ({ id, name: id }));
    writeFileSync(
      join(root, "orgs.json"),
      JSON.stringify({
        orgs: [
          {
            id: "default",
            name: "Default org",
            teams: [{ id: "default", name: "Team", projects }],
          },
        ],
      }),
    );
    writeFileSync(
      join(root, "users.json"),
      JSON.stringify({
        users: [
          { id: "lee", name: "Lee", teams: [{ teamId: "default", role: "lead" }] },
          { id: "ana", name: "Ana", teams: [{ teamId: "default", role: "member" }] },
          { id: "bo", name: "Bo", teams: [{ teamId: "default", role: "member" }] },
        ],
      }),
    );
    server = new HenosisServer({ root, model: new ScriptedModel(), tools: defaultTools() });
    base = `http://127.0.0.1:${await server.listen(0)}`;
  });
  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("starts empty, and two approved sessions of one workflow are not yet a benchmark", async () => {
    expect((await listing()).benchmarks).toEqual([]);
    await work(
      session("api", "s-api", "ana", "Ana", true),
      "ana",
      "Add a rate limiter for the API",
    );
    await work(session("gateway", "s-gw", "bo", "Bo"), "bo", "Add a rate limiter to the gateway");
    expect(await server.benchmarkWatcher.check("default")).toEqual([]);
    expect((await listing()).benchmarks).toEqual([]);
  });

  it("a private session of the same workflow is never used automatically", async () => {
    const sh = session("side", "s-private", "ana", "Ana");
    expect(
      (await call("PUT", "/api/projects/side/sessions/s-private/privacy", "ana", { private: true }))
        .status,
    ).toBe(200);
    await work(sh, "ana", "Add a rate limiter for the side door");
    expect(await server.benchmarkWatcher.check("default")).toEqual([]);
    expect((await listing()).benchmarks).toEqual([]);
  });

  it("the third approved session makes a benchmark with a case from each, raised once to the lead", async () => {
    await work(
      session("uploads", "s-up", "ana", "Ana"),
      "ana",
      "Add a rate limiter for uploads, as Bo asked",
    );
    // The watcher looks when the session comes to rest; nothing is made twice.
    await pause(250);
    expect(await server.benchmarkWatcher.check("default")).toEqual([]);
    const list = await listing();
    expect(list.benchmarks.map((b) => [b.name, b.origin, b.status, b.cases.length])).toEqual([
      ["Add a rate limiter", "auto", "active", 3],
    ]);
    expect(list.shell).toBe(true);
    const bench = (
      (await call("GET", `/api/benchmarks/default/${list.benchmarks[0]?.id}`, "ana")).body as {
        benchmark: Benchmark;
      }
    ).benchmark;
    expect(bench.cases.map((c) => c.source.sessionId).sort()).toEqual(["s-api", "s-gw", "s-up"]);
    const up = bench.cases.find((c) => c.source.sessionId === "s-up") as BenchmarkCase;
    // The task has no names in it; the case holds the starting files and what was approved.
    expect(up.task.directive).toBe("Add a rate limiter for uploads, as a teammate asked");
    expect(up.addedBy).toBe("watcher");
    expect(up.start.files).toEqual([]);
    expect(up.expect.files.map((f) => f.path)).toEqual([
      "PLAN.md",
      "src/add_a_rate_limiter_for_u.mjs",
      "test/add_a_rate_limiter_for_u.test.mjs",
    ]);
    expect(up.expect.files.every((f) => typeof f.content === "string")).toBe(true);
    // The test command that was approved and passed in the source session.
    expect(up.expect.test).toEqual({
      command: "node",
      args: ["--test", "test/add_a_rate_limiter_for_u.test.mjs"],
    });
    expect(up.expect.waited).toBe(1);
    expect(up.expect.tokens).toBeGreaterThan(0);
    // The session that planned first says so, with one more step that waited on a person.
    const api = bench.cases.find((c) => c.source.sessionId === "s-api") as BenchmarkCase;
    expect(api.task.planFirst).toBe(true);
    expect(api.expect.planFirst).toBe(true);
    expect(api.expect.waited).toBe(2);
    // Raised once to the lead, with the page it opens; not to the members.
    const inbox = (await call("GET", "/api/notifications", "lee")).body as {
      notifications: { title: string; route: string; tag: string }[];
    };
    const raised = inbox.notifications.filter((n) => n.tag === `benchmark:${bench.id}`);
    expect(raised.map((n) => n.title)).toEqual(["A benchmark from 3 sessions: Add a rate limiter"]);
    expect(raised[0]?.route).toBe(`#/benchmarks/default/${bench.id}`);
    const anas = (await call("GET", "/api/notifications", "ana")).body as {
      notifications: { tag: string }[];
    };
    expect(anas.notifications.some((n) => n.tag.startsWith("benchmark:"))).toBe(false);
  });

  it("a lead runs it: every case passes with its scores, and the test command ran here", async () => {
    const bench = (await listing()).benchmarks[0] as Benchmark;
    // A member reads, and does not run.
    expect(
      (await call("POST", `/api/benchmarks/default/${bench.id}/run`, "ana", { targets: [{}] }))
        .status,
    ).toBe(403);
    const started = await call("POST", `/api/benchmarks/default/${bench.id}/run`, "lee", {
      targets: [{ provider: null, model: "", skills: false }],
    });
    expect(started.status).toBe(202);
    const run = await finished((started.body as { runs: BenchmarkRun[] }).runs[0]?.id ?? "");
    expect(run.status).toBe("done");
    expect(run.model).toBe("scripted-v1");
    expect(run.shell).toBe(true);
    expect(run.summary).toMatchObject({
      cases: 3,
      finished: 3,
      passed: 3,
      tests: { pass: 3, fail: 0, notRun: 0, none: 0 },
      refused: 0,
    });
    expect(run.summary.tokens).toBeGreaterThan(0);
    const full = (
      (await call("GET", `/api/benchmarks/default/${bench.id}`, "lee")).body as {
        benchmark: Benchmark;
      }
    ).benchmark;
    const named = full.cases.find((c) => c.source.sessionId === "s-up")?.id;
    for (const c of run.cases) {
      expect(c.passed).toBe(true);
      expect(c.tests).toBe("pass");
      expect(c.testsNote).toMatch(/^exit 0/);
      expect(c.files.every((f) => f.present)).toBe(true);
      // The same task on the same model gives the approved files back. The task that had a
      // name taken out of it reads a little differently, so its plan does too: close, not equal.
      if (c.caseId === named) {
        expect(c.filesMatched).toBeLessThan(1);
        expect(c.filesMatched).toBeGreaterThan(0.7);
      } else expect(c.files.every((f) => f.similarity === 1)).toBe(true);
      // The run's own files are kept for the compare view.
      expect(c.files.every((f) => typeof f.content === "string")).toBe(true);
    }
    expect(run.summary.filesMatched).toBeGreaterThan(0.9);
    const planned = run.cases.find((c) => c.planFirst !== "not_asked");
    expect(planned?.planFirst).toBe("followed");
    // The plan was approved by the run and the test command would have asked: two steps for a person.
    expect(planned?.waited).toBe(2);
    // The run is on no board and in no search, and its tokens are in the workspace's usage.
    expect(server.sessions().some((id) => id.startsWith("bench-"))).toBe(false);
    const usage = (await call("GET", "/api/usage?org=default", "lee")).body as {
      byProject: { projectId: string; name: string; usage: { input: number } }[];
      bySession: { sessionId: string; title: string }[];
    };
    const hidden = usage.byProject.find((p) => p.projectId === "benchmarks:default");
    expect(hidden?.name).toBe("Benchmarks");
    expect(hidden?.usage.input).toBeGreaterThan(0);
    expect(usage.bySession.find((s) => s.sessionId === run.id)?.title).toBe(
      "Benchmark run: Add a rate limiter",
    );
  });

  it("a run with the team's skills shows different numbers from one without", async () => {
    const skill = await call("POST", "/api/skills/default", "lee", {
      name: "rate-limiter",
      description: "Use this to add a rate limiter.",
      body: "1. Also write `docs/limits.md` with the limits and how to change them",
    });
    expect(skill.status).toBe(201);
    const bench = (await listing()).benchmarks[0] as Benchmark;
    const started = await call("POST", `/api/benchmarks/default/${bench.id}/run`, "lee", {
      targets: [
        { provider: null, model: "", skills: true },
        { provider: null, model: "", skills: false },
      ],
    });
    expect(started.status).toBe(202);
    const [withId, withoutId] = (started.body as { runs: BenchmarkRun[] }).runs.map((r) => r.id);
    const withSkills = await finished(withId ?? "");
    const without = await finished(withoutId ?? "");
    expect(withSkills.group).toBe(without.group);
    // With the skill the agent read it, listed its steps in the plan and wrote one more file.
    expect(withSkills.summary.filesMatched).toBeLessThan(without.summary.filesMatched);
    expect(withSkills.summary.filesMatched).toBeGreaterThan(0.7);
    expect(withSkills.summary.tokens).toBeGreaterThan(without.summary.tokens);
    expect(withSkills.cases[0]?.extraFiles).toContain("docs/limits.md");
    // Every required file is still written; a plan that drifted too far from the approved one fails its case.
    expect(withSkills.cases.every((c) => c.files.every((f) => f.present))).toBe(true);
    expect(withSkills.summary.passed).toBeGreaterThanOrEqual(2);
    expect(without.summary.passed).toBe(3);
    // A benchmark's reading of a skill is not a use of it by the team.
    const library = (await call("GET", "/api/skills/default", "lee")).body as {
      skills: { name: string; useCount: number }[];
    };
    expect(library.skills.find((s) => s.name === "rate-limiter")?.useCount).toBe(0);
  });

  it("a rubric line is skipped without a model key, and the score says so", async () => {
    const bench = (await listing()).benchmarks[0] as Benchmark;
    const put = await call("PUT", `/api/benchmarks/default/${bench.id}`, "lee", {
      rubric: ["The limiter must keep a burst allowance"],
    });
    expect(put.status).toBe(200);
    expect(
      (await call("PUT", `/api/benchmarks/default/${bench.id}`, "ana", { rubric: [] })).status,
    ).toBe(403);
    const started = await call("POST", `/api/benchmarks/default/${bench.id}/run`, "lee", {
      targets: [{ skills: false }],
    });
    const run = await finished((started.body as { runs: BenchmarkRun[] }).runs[0]?.id ?? "");
    expect(run.summary.rubric).toEqual({ pass: 0, fail: 0, skipped: 3 });
    expect(run.cases[0]?.rubric[0]).toMatchObject({ verdict: "skipped", reason: NO_JUDGE });
    expect(run.summary.passed).toBe(3);
  });

  it("a fourth session of the workflow joins the benchmark; a dismissed workflow is not proposed again", async () => {
    await work(session("docs", "s-docs", "bo", "Bo"), "bo", "Add a rate limiter for the docs site");
    await pause(250);
    const one = (await listing()).benchmarks;
    expect(one.map((b) => b.cases.length)).toEqual([4]);
    const id = one[0]?.id ?? "";
    // A lead takes a case out: the watcher does not bring it back.
    const full = (
      (await call("GET", `/api/benchmarks/default/${id}`, "lee")).body as { benchmark: Benchmark }
    ).benchmark;
    const docsCase = full.cases.find((c) => c.source.sessionId === "s-docs") as BenchmarkCase;
    expect(
      (await call("DELETE", `/api/benchmarks/default/${id}/cases/${docsCase.id}`, "ana")).status,
    ).toBe(403);
    expect(
      (await call("DELETE", `/api/benchmarks/default/${id}/cases/${docsCase.id}`, "lee")).status,
    ).toBe(200);
    await server.benchmarkWatcher.check("default");
    expect((await listing()).benchmarks.map((b) => b.cases.length)).toEqual([3]);
    // Dismissed: it cannot be run, and nothing new is proposed for it.
    expect((await call("POST", `/api/benchmarks/default/${id}/dismiss`, "lee", {})).status).toBe(
      200,
    );
    expect(
      (await call("POST", `/api/benchmarks/default/${id}/run`, "lee", { targets: [{}] })).status,
    ).toBe(409);
    expect(await server.benchmarkWatcher.check("default")).toEqual([]);
    expect((await listing()).benchmarks.map((b) => b.status)).toEqual(["dismissed"]);
    expect((await call("POST", `/api/benchmarks/default/${id}/restore`, "lee", {})).status).toBe(
      200,
    );
  });

  it("a private session is added only by its owner, and a finished one by a lead by hand", async () => {
    const id = (await listing()).benchmarks[0]?.id ?? "";
    // The lead cannot read the private session at all: it does not exist for them.
    expect(
      (
        await call("POST", "/api/benchmarks/default/cases", "lee", {
          sessionId: "s-private",
          benchmarkId: id,
        })
      ).status,
    ).toBe(404);
    expect((await call("GET", "/api/benchmarks/default/session/s-private", "lee")).status).toBe(
      404,
    );
    const mine = (await call("GET", "/api/benchmarks/default/session/s-private", "ana")).body as {
      ready: boolean;
      private: boolean;
      canAdd: boolean;
    };
    expect(mine).toMatchObject({ ready: true, private: true, canAdd: true });
    const added = await call("POST", "/api/benchmarks/default/cases", "ana", {
      sessionId: "s-private",
      benchmarkId: id,
    });
    expect(added.status).toBe(201);
    // The owner's choice stands when the watcher looks again; the lead sees the case without the session's name.
    await server.benchmarkWatcher.check("default");
    const list = await listing();
    const kase = list.benchmarks[0]?.cases.find((c) => c.source.sessionId === "s-private");
    expect(kase?.source.open).toBe(false);
    expect((kase?.source as { sessionTitle?: string } | undefined)?.sessionTitle).toBe("");
    // By hand: a member may not; a lead may, and a session that is not finished is refused with the reason.
    expect(
      (await call("POST", "/api/benchmarks/default/cases", "bo", { sessionId: "s-docs" })).status,
    ).toBe(403);
    const fresh = session("side", "s-idle", "bo", "Bo");
    fresh.session.note(M, "bo", "nothing yet");
    const refused = await call("POST", "/api/benchmarks/default/cases", "lee", {
      sessionId: "s-idle",
    });
    expect(refused.status).toBe(409);
    expect((refused.body as { error: string }).error).toContain("no directive from a person");
    const hand = await call("POST", "/api/benchmarks/default/cases", "lee", {
      sessionId: "s-docs",
      name: "Docs limiter",
    });
    expect(hand.status).toBe(201);
    expect((hand.body as { benchmark: Benchmark }).benchmark).toMatchObject({
      name: "Docs limiter",
      origin: "hand",
    });
  });

  it("a session that goes private after a case was drawn from it loses the case", async () => {
    const id = (await listing()).benchmarks.find((b) => b.origin === "auto")?.id ?? "";
    expect(
      (await call("PUT", "/api/projects/gateway/sessions/s-gw/privacy", "bo", { private: true }))
        .status,
    ).toBe(200);
    await server.benchmarkWatcher.check("default");
    const bench = (
      (await call("GET", `/api/benchmarks/default/${id}`, "lee")).body as { benchmark: Benchmark }
    ).benchmark;
    expect(bench.cases.some((c) => c.source.sessionId === "s-gw")).toBe(false);
    expect(JSON.stringify(bench)).not.toContain("add_a_rate_limiter_to_th");
  });

  it("exports a benchmark with its cases and runs as one self-describing file", async () => {
    const id = (await listing()).benchmarks.find((b) => b.origin === "auto")?.id ?? "";
    const file = (await call("GET", `/api/benchmarks/default/${id}/export`, "ana")).body as {
      format: string;
      about: string;
      benchmark: Benchmark;
      runs: BenchmarkRun[];
    };
    expect(file.format).toBe(BENCHMARK_FORMAT);
    expect(file.about).toContain("not a proof of correctness");
    expect(file.benchmark.cases.length).toBeGreaterThan(0);
    expect(file.runs.length).toBe(4);
    // The stored document holds no key and no token.
    const doc = JSON.stringify(server.store.readDoc("benchmarks"));
    expect(doc).not.toMatch(/sk-|secret|token"/i);
  });
});

describe("benchmarks on a server of workspaces", () => {
  let h: Harness;
  const judged: ModelRequest[] = [];
  let verdict = "1: PASS - the module keeps a burst";

  const session = (projectId: string, id: string, owner: string, name: string) => {
    const sh = h.server
      .project(projectId)
      .session(id, { title: id, ownerId: owner, ownerName: name });
    sh.session.join(M, { id: owner, kind: "human", name }, "owner");
    return sh;
  };

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), {
      checkKey: async () => ({ ok: true }),
      listModels: async () => [],
      buildKeyed: (_key, id, endpoint) => ({
        name: id,
        provider: endpoint.provider,
        async complete(req: ModelRequest) {
          if (!req.system) return new ScriptedModel().complete(req);
          judged.push(req);
          return {
            text: verdict,
            toolCalls: [],
            done: true,
            usage: { input: 200, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        },
      }),
    });
    await h.workspace("Acme", "ana", ["cy"]);
    for (const name of ["Two", "Three"])
      expect((await h.call("POST", "/api/workspaces/acme/projects", "ana", { name })).status).toBe(
        201,
      );
  });
  afterAll(() => h.close());

  it("no command runs here: the test check is recorded as not run, and the run still scores", async () => {
    await work(
      session("acme-main", "w1", "ana", "Ana"),
      "ana",
      "Build the tide table parser for Leith",
    );
    await work(
      session("acme-two", "w2", "ana", "Ana"),
      "ana",
      "Build the tide table parser for Dover",
    );
    await work(
      session("acme-three", "w3", "cy", "Cy"),
      "cy",
      "Build the tide table parser for Oban",
    );
    await h.server.benchmarkWatcher.check("acme");
    const list = (await h.call("GET", "/api/benchmarks/acme", "cy")).body as {
      benchmarks: Benchmark[];
      shell: boolean;
      judge: boolean;
      can: { manage: boolean };
    };
    expect(list.benchmarks.map((b) => b.name)).toEqual(["Build the tide table parser"]);
    expect(list).toMatchObject({ shell: false, judge: false, can: { manage: false } });
    const id = list.benchmarks[0]?.id ?? "";
    // The source sessions ran no command here, so the cases hold no test command.
    const started = await h.call("POST", `/api/benchmarks/acme/${id}/run`, "ana", {
      targets: [{}],
    });
    expect(started.status).toBe(202);
    await h.server.benchmarkRunner.idle();
    const run = (
      (
        await h.call(
          "GET",
          `/api/benchmarks/acme/runs/${(started.body as { runs: BenchmarkRun[] }).runs[0]?.id}`,
          "ana",
        )
      ).body as { run: BenchmarkRun }
    ).run;
    expect(run).toMatchObject({ status: "done", shell: false });
    expect(run.summary).toMatchObject({ passed: 3, filesMatched: 1 });
    expect(run.summary.tests).toEqual({ pass: 0, fail: 0, notRun: 0, none: 3 });
  });

  it("a case that carries a test command is recorded as not run here", async () => {
    const bench = h.server.benchmarks.list("acme")[0] as Benchmark;
    // A case from a self-hosted server would carry the command; here nothing executes it.
    const kase = bench.cases[0] as BenchmarkCase;
    kase.expect.test = { command: "node", args: ["--test", "test/x.test.mjs"] };
    const run = h.server.benchmarkRunner.start(
      "acme",
      bench.id,
      [{ provider: null, model: "", skills: true }],
      {
        id: "ana",
        name: "Ana",
      },
    )[0] as BenchmarkRun;
    await h.server.benchmarkRunner.idle();
    const done = h.server.benchmarks.run("acme", run.id) as BenchmarkRun;
    const first = done.cases.find((c) => c.caseId === kase.id);
    expect(first).toMatchObject({ tests: "not_run", testsNote: NOT_RUN_HERE, passed: true });
    expect(done.summary.tests.notRun).toBe(1);
    kase.expect.test = null;
  });

  it("on the workspace's own key a rubric line is judged with one call per case, and a fail fails the case", async () => {
    const key = await h.call("PUT", "/api/workspaces/acme/model", "ana", {
      key: "sk-ant-api03-ACMEACMEACMEACMEACMEACMEACMEACME-acme",
    });
    expect(key.status).toBe(200);
    const id = h.server.benchmarks.list("acme")[0]?.id ?? "";
    expect(
      (
        await h.call("PUT", `/api/benchmarks/acme/${id}`, "ana", {
          rubric: ["Keeps a burst allowance"],
        })
      ).status,
    ).toBe(200);
    const list = (await h.call("GET", "/api/benchmarks/acme", "ana")).body as {
      judge: boolean;
      targets: { provider: string | null; model: string }[];
    };
    expect(list.judge).toBe(true);
    expect(list.targets.map((t) => t.provider)).toEqual([null, "anthropic"]);
    const go = async () => {
      const started = await h.call("POST", `/api/benchmarks/acme/${id}/run`, "ana", {
        targets: [{ provider: "anthropic", model: "", skills: false }],
      });
      expect(started.status).toBe(202);
      await h.server.benchmarkRunner.idle();
      return h.server.benchmarks.run(
        "acme",
        (started.body as { runs: BenchmarkRun[] }).runs[0]?.id ?? "",
      ) as BenchmarkRun;
    };
    const passed = await go();
    expect(judged.length).toBe(3);
    expect(judged[0]?.intentText).toContain("1. Keeps a burst allowance");
    expect(passed.provider).toBe("anthropic");
    expect(passed.summary.rubric).toEqual({ pass: 3, fail: 0, skipped: 0 });
    expect(passed.summary.passed).toBe(3);
    expect(passed.cases[0]?.judgeTokens).toBe(210);
    verdict = "1: FAIL - nothing refills";
    const failed = await go();
    expect(failed.summary.rubric.fail).toBe(3);
    expect(failed.summary.passed).toBe(0);
    expect(failed.cases[0]?.rubric[0]).toMatchObject({
      verdict: "fail",
      reason: "nothing refills",
    });
    // A provider the workspace has not connected is refused: nothing starts on anyone else's key.
    const other = await h.call("POST", `/api/benchmarks/acme/${id}/run`, "ana", {
      targets: [{ provider: "openai", model: "", skills: false }],
    });
    expect(other.status).toBe(409);
    expect((other.body as { error: string }).error).toContain("has not connected that provider");
  });

  it("a run can be cancelled, and one the server lost is closed as failed", async () => {
    const id = h.server.benchmarks.list("acme")[0]?.id ?? "";
    // Two runs side by side; the second is cancelled while its cases still wait their turn.
    const ids = h.server.benchmarkRunner
      .start(
        "acme",
        id,
        [
          { provider: null, model: "", skills: false },
          { provider: null, model: "", skills: true },
        ],
        { id: "ana", name: "Ana" },
      )
      .map((r) => r.id);
    expect(h.server.benchmarkRunner.cancel("acme", ids[1] ?? "").status).toBe("queued");
    await h.server.benchmarkRunner.idle();
    expect(h.server.benchmarks.run("acme", ids[0] ?? "")?.status).toBe("done");
    const second = h.server.benchmarks.run("acme", ids[1] ?? "") as BenchmarkRun;
    expect(second.status).toBe("cancelled");
    expect(second.cases.every((c) => c.status === "cancelled")).toBe(true);
    expect(second.summary.tokens).toBe(0);
    // Over HTTP: a member may not cancel; a lead's cancel of a run that is over changes nothing.
    expect(
      (await h.call("POST", `/api/benchmarks/acme/runs/${ids[0]}/cancel`, "cy", {})).status,
    ).toBe(403);
    const again = await h.call("POST", `/api/benchmarks/acme/runs/${ids[0]}/cancel`, "ana", {});
    expect((again.body as { run: BenchmarkRun }).run.status).toBe("done");
    // A run the document says is going that no process holds.
    h.server.benchmarks.patchRun("acme", ids[0] ?? "", (r) => {
      r.status = "running";
    });
    const seen = (await h.call("GET", `/api/benchmarks/acme/runs/${ids[0]}`, "ana")).body as {
      run: BenchmarkRun;
    };
    expect(seen.run.status).toBe("failed");
    expect(seen.run.note).toContain("The server stopped");
  });
});
