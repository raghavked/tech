import { describe, expect, it } from "vitest";
import {
  type BenchRun,
  benchPaths,
  type CaseResult,
  compareRuns,
  modelOf,
  niceCeil,
  passRate,
  percent,
  runOpen,
  trendOf,
  wallOf,
} from "./benchmarks.js";
import { groupOf, matchesFilter } from "./inbox.js";
import { parseHash } from "./router.js";

const kase = (over: Partial<CaseResult> = {}): CaseResult => ({
  caseId: "c1",
  status: "done",
  passed: true,
  files: [],
  extraFiles: [],
  filesMatched: 1,
  tests: "none",
  testsNote: "",
  rubric: [],
  planFirst: "not_asked",
  waited: 0,
  refused: [],
  tokens: 100,
  judgeTokens: 0,
  turns: 1,
  wallMs: 10,
  ended: "done",
  note: "",
  ...over,
});

const run = (id: string, over: Partial<BenchRun> = {}): BenchRun => ({
  id,
  benchmarkId: "bm_1",
  group: "g",
  startedBy: "lee",
  startedByName: "Lee",
  startedAt: "2026-11-30T10:00:00.000Z",
  finishedAt: "2026-11-30T10:00:05.000Z",
  status: "done",
  target: { provider: null, model: "", skills: true },
  model: "scripted-v1",
  provider: "",
  shell: false,
  cases: [kase()],
  summary: {
    cases: 3,
    finished: 3,
    passed: 3,
    filesMatched: 1,
    tests: { pass: 0, fail: 0, notRun: 0, none: 3 },
    rubric: { pass: 0, fail: 0, skipped: 0 },
    tokens: 3000,
    waited: 0,
    refused: 0,
    wallMs: 30,
  },
  note: "",
  ...over,
});

describe("benchmarks: reading a run", () => {
  it("names a run by the model that answered, else the one asked for", () => {
    expect(modelOf(run("a"))).toBe("scripted-v1");
    expect(
      modelOf(run("a", { model: "", target: { provider: "openai", model: "m-1", skills: true } })),
    ).toBe("m-1");
    expect(modelOf(run("a", { model: "" }))).toBe("the workspace's model");
  });

  it("reads a pass rate over the cases that finished, and none before any did", () => {
    expect(passRate(run("a"))).toBe(1);
    const some = run("a");
    some.summary = { ...some.summary, finished: 3, passed: 2 };
    expect(percent(passRate(some) ?? 0)).toBe("67%");
    some.summary = { ...some.summary, finished: 0, passed: 0 };
    expect(passRate(some)).toBeNull();
    expect(runOpen(run("a", { status: "running" }))).toBe(true);
    expect(runOpen(run("a", { status: "cancelled" }))).toBe(false);
  });

  it("says how long a case took in the unit a person reads", () => {
    expect(wallOf(320)).toBe("320 ms");
    expect(wallOf(1400)).toBe("1.4 s");
    expect(wallOf(125_000)).toBe("2 min 5 s");
  });
});

describe("benchmarks: the chart", () => {
  it("draws the finished runs oldest first, one series per model, each point with its skills", () => {
    const runs = [
      run("r3", { startedAt: "2026-11-30T12:00:00.000Z", model: "other-model" }),
      run("r1", {
        startedAt: "2026-11-30T10:00:00.000Z",
        target: { provider: null, model: "", skills: false },
      }),
      run("r2", { startedAt: "2026-11-30T11:00:00.000Z" }),
      // Not on the chart: it never finished, or it was cancelled.
      run("r4", { startedAt: "2026-11-30T13:00:00.000Z", status: "running" }),
      run("r5", { startedAt: "2026-11-30T14:00:00.000Z", status: "cancelled" }),
    ];
    const { series, count } = trendOf(runs);
    expect(count).toBe(3);
    expect(series.map((s) => [s.model, s.points.map((p) => [p.runId, p.at, p.skills])])).toEqual([
      [
        "scripted-v1",
        [
          ["r1", 0, false],
          ["r2", 1, true],
        ],
      ],
      ["other-model", [["r3", 2, true]]],
    ]);
    expect(series[0]?.points[0]).toMatchObject({ passRate: 1, tokens: 3000 });
    expect(trendOf([])).toEqual({ series: [], count: 0 });
  });

  it("ends an axis on a round number at or above the largest value", () => {
    expect(niceCeil(0)).toBe(1);
    expect(niceCeil(53_729)).toBe(100_000);
    expect(niceCeil(30_077)).toBe(50_000);
    expect(niceCeil(1800)).toBe(2000);
    expect(niceCeil(1000)).toBe(1000);
  });
});

describe("benchmarks: two runs side by side", () => {
  it("says which files differ: one has it and the other does not, or the text is not the same", () => {
    const file = (path: string, content: string | null, similarity = 1, present = true) => ({
      path,
      present,
      similarity,
      content,
    });
    const a = run("a", {
      cases: [
        kase({
          files: [
            file("PLAN.md", "one\ntwo\n", 0.8),
            file("src/a.mjs", "same\n"),
            file("x.md", null, 0, false),
          ],
        }),
      ],
    });
    const b = run("b", {
      cases: [
        kase({
          files: [file("PLAN.md", "one\n"), file("src/a.mjs", "same\n"), file("x.md", "there\n")],
        }),
        kase({ caseId: "c2" }),
      ],
    });
    const out = compareRuns(a, b);
    expect(out.map((c) => c.caseId)).toEqual(["c1", "c2"]);
    expect(out[0]?.files.map((f) => [f.path, f.differs])).toEqual([
      ["PLAN.md", true],
      ["src/a.mjs", false],
      ["x.md", true],
    ]);
    // A case only one run has is still listed, with the side that is missing left empty.
    expect(out[1]).toMatchObject({ a: null });
    expect(out[1]?.b?.caseId).toBe("c2");
  });

  it("falls back to the scores when the text of a file was not kept", () => {
    const a = run("a", {
      cases: [kase({ files: [{ path: "f", present: true, similarity: 0.9, content: null }] })],
    });
    const b = run("b", {
      cases: [kase({ files: [{ path: "f", present: true, similarity: 0.9, content: null }] })],
    });
    expect(compareRuns(a, b)[0]?.files[0]?.differs).toBe(false);
    (b.cases[0] as CaseResult).files[0] = {
      path: "f",
      present: true,
      similarity: 0.5,
      content: null,
    };
    expect(compareRuns(a, b)[0]?.files[0]?.differs).toBe(true);
  });
});

describe("benchmarks: routes and the inbox", () => {
  it("parses the page's routes, with one run or two", () => {
    expect(parseHash("#/benchmarks")).toEqual({
      name: "benchmarks",
      orgId: null,
      benchmarkId: null,
      run: null,
      vs: null,
    });
    expect(parseHash(benchPaths.one("acme", "bm_1"))).toMatchObject({
      name: "benchmarks",
      orgId: "acme",
      benchmarkId: "bm_1",
      run: null,
    });
    expect(parseHash(benchPaths.run("acme", "bm_1", "run_2", "run_1"))).toMatchObject({
      benchmarkId: "bm_1",
      run: "run_2",
      vs: "run_1",
    });
  });

  it("a benchmark raised to a lead sits with the mentions and stops nothing", () => {
    const n = {
      id: "n1",
      userId: "lee",
      kind: "benchmark" as const,
      who: "A benchmark",
      verb: "from 3 sessions:",
      what: "Add a rate limiter",
      title: "A benchmark from 3 sessions: Add a rate limiter",
      body: "Made from work the team approved · kept unless you dismiss it",
      link: "henosis://inbox",
      route: "#/benchmarks/acme/bm_1",
      tag: "benchmark:bm_1",
      at: 1,
      read: false,
    };
    expect(groupOf(n)).toBe("mentions");
    expect(matchesFilter(n, "mentions")).toBe(true);
    expect(matchesFilter(n, "needs-you")).toBe(false);
    expect(groupOf({ ...n, read: true })).toBe("done");
  });
});
