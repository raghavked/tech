/**
 * Benchmarks on a server of workspaces: benchmarks, cases and runs belong to one workspace. A
 * person outside it reads and writes none of it over HTTP (every route answers as for a
 * workspace that does not exist), a workflow is counted inside one workspace only, and a case
 * never carries another workspace's content, whoever asks for it.
 */
import { planForGoal } from "@henosis/kernel";
import { MAIN_BRANCH } from "@henosis/protocol";
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { benchmarkProjectId } from "../src/benchmarkRun.js";
import type { Benchmark, BenchmarkRun } from "../src/benchmarks.js";
import type { SessionHost } from "../src/host.js";
import { type Harness, harness, pause } from "./harness.js";

const M = MAIN_BRANCH;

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
    const last = st.turns[st.turns.length - 1];
    if (!st.currentTurn && last?.summary.startsWith("DONE")) break;
    await pause(10);
  }
  await driving;
}

describe("benchmarks on a server of workspaces: tenancy", () => {
  let h: Harness;
  let acme: Benchmark;
  let run: BenchmarkRun;

  const session = (projectId: string, id: string, owner: string, name: string) => {
    const sh = h.server
      .project(projectId)
      .session(id, { title: id, ownerId: owner, ownerName: name });
    sh.session.join(M, { id: owner, kind: "human", name }, "owner");
    return sh;
  };

  beforeAll(async () => {
    h = await harness(new ScriptedModel());
    await h.workspace("Acme", "ana", ["cy"]);
    await h.workspace("Beta", "bo");
    for (const org of ["acme", "beta"])
      for (const name of ["Two", "Three"])
        expect(
          (
            await h.call("POST", `/api/workspaces/${org}/projects`, org === "acme" ? "ana" : "bo", {
              name,
            })
          ).status,
        ).toBe(201);
  });
  afterAll(() => h.close());

  it("a workflow is counted inside one workspace: two sessions here and one there are not three", async () => {
    await work(
      session("acme-main", "a1", "ana", "Ana"),
      "ana",
      "Build the zebra quartz importer for Leith",
    );
    await work(
      session("acme-two", "a2", "ana", "Ana"),
      "ana",
      "Build the zebra quartz importer for Dover",
    );
    await work(
      session("beta-main", "b1", "bo", "Bo"),
      "bo",
      "Build the zebra quartz importer for Oban",
    );
    expect(await h.server.benchmarkWatcher.check("acme")).toEqual([]);
    expect(await h.server.benchmarkWatcher.check("beta")).toEqual([]);
    expect(h.server.benchmarks.list("acme")).toEqual([]);
    expect(h.server.benchmarks.list("beta")).toEqual([]);
  });

  it("a benchmark is made from its own workspace's sessions, and holds nothing of another's", async () => {
    await work(
      session("acme-three", "a3", "cy", "Cy"),
      "cy",
      "Build the zebra quartz importer for Hull",
    );
    await h.server.benchmarkWatcher.check("acme");
    await work(
      session("beta-two", "b2", "bo", "Bo"),
      "bo",
      "Build the zebra quartz importer for Wick, the beta-only-word job",
    );
    await h.server.benchmarkWatcher.check("beta");
    const made = h.server.benchmarks.list("acme");
    expect(made.map((b) => [b.name, b.cases.length])).toEqual([
      ["Build the zebra quartz importer", 3],
    ]);
    acme = made[0] as Benchmark;
    expect(acme.cases.map((c) => c.source.sessionId).sort()).toEqual(["a1", "a2", "a3"]);
    expect(acme.cases.every((c) => c.source.projectId.startsWith("acme-"))).toBe(true);
    // Beta has two sessions of it: no benchmark there, and nothing of Beta in Acme's document.
    expect(h.server.benchmarks.list("beta")).toEqual([]);
    const doc = h.server.store.readDoc("benchmarks") as { orgs: Record<string, unknown> };
    expect(Object.keys(doc.orgs)).toEqual(["acme"]);
    const text = JSON.stringify(doc);
    expect(text).not.toContain("Oban");
    expect(text).not.toContain("beta-only-word");
    expect(text).not.toContain("build_the_zebra_quartz_i_b");
    // Only Acme's admin was told.
    const told = async (user: string) =>
      (
        (await h.call("GET", "/api/notifications", user)).body as {
          notifications: { tag: string }[];
        }
      ).notifications.filter((n) => n.tag.startsWith("benchmark:")).length;
    expect(await told("ana")).toBe(1);
    expect(await told("bo")).toBe(0);
    expect(await told("cy")).toBe(0);
  });

  it("a run stays in its workspace: its sessions are in no project anyone can open", async () => {
    const started = await h.call("POST", `/api/benchmarks/acme/${acme.id}/run`, "ana", {
      targets: [{}],
    });
    expect(started.status).toBe(202);
    await h.server.benchmarkRunner.idle();
    run = h.server.benchmarks.run(
      "acme",
      (started.body as { runs: BenchmarkRun[] }).runs[0]?.id ?? "",
    ) as BenchmarkRun;
    expect(run.summary.passed).toBe(3);
    // The hidden project is no project of the server's: nothing lists it, nothing opens it.
    const hidden = benchmarkProjectId("acme");
    expect(h.server.orgs.project(hidden)).toBeNull();
    expect([...h.server.projects.keys()]).not.toContain(hidden);
    expect(
      (await h.call("GET", `/api/projects/${encodeURIComponent(hidden)}/brief`, "ana")).status,
    ).toBe(404);
    const joined = await h.join("ana", "Ana", hidden, "bench-x");
    expect(joined.errors().join(" ")).toMatch(/unknown project|not found/);
    // Nobody was told anything, and Beta's usage does not hold Acme's run.
    const betaUsage = (await h.call("GET", "/api/usage?org=beta", "bo")).body as {
      byProject: { projectId: string }[];
      bySession: { sessionId: string }[];
    };
    expect(betaUsage.byProject.some((p) => p.projectId.startsWith("benchmarks:"))).toBe(false);
    expect(betaUsage.bySession.some((s) => s.sessionId === run.id)).toBe(false);
    const acmeUsage = (await h.call("GET", "/api/usage?org=acme", "ana")).body as {
      byProject: { projectId: string }[];
    };
    expect(acmeUsage.byProject.map((p) => p.projectId)).toContain(hidden);
    // Bo asking for Acme's usage reads his own workspace instead.
    const asked = (await h.call("GET", "/api/usage?org=acme", "bo")).body as {
      byProject: { projectId: string }[];
    };
    expect(asked.byProject.some((p) => p.projectId === hidden)).toBe(false);
  });

  it("an outsider gets 404 on every route, read or write, and learns nothing", async () => {
    const caseId = acme.cases[0]?.id ?? "";
    const routes: [string, string, unknown?][] = [
      ["GET", "/api/benchmarks/acme"],
      ["POST", "/api/benchmarks/acme/cases", { sessionId: "a1" }],
      ["GET", "/api/benchmarks/acme/session/a1"],
      ["GET", `/api/benchmarks/acme/runs/${run.id}`],
      ["POST", `/api/benchmarks/acme/runs/${run.id}/cancel`, {}],
      ["GET", `/api/benchmarks/acme/${acme.id}`],
      ["PUT", `/api/benchmarks/acme/${acme.id}`, { name: "Mine now", rubric: ["x"] }],
      ["POST", `/api/benchmarks/acme/${acme.id}/dismiss`, {}],
      ["POST", `/api/benchmarks/acme/${acme.id}/restore`, {}],
      ["POST", `/api/benchmarks/acme/${acme.id}/run`, { targets: [{}] }],
      ["DELETE", `/api/benchmarks/acme/${acme.id}/cases/${caseId}`],
      ["GET", `/api/benchmarks/acme/${acme.id}/export`],
      ["GET", "/api/benchmarks/nowhere"],
    ];
    for (const [method, path, body] of routes) {
      const res = await h.call(method, path, "bo", body);
      expect([method, path, res.status]).toEqual([method, path, 404]);
      expect(res.text).not.toContain("zebra");
      expect(res.text).not.toContain(acme.id);
    }
    // Nobody signed in reads nothing either.
    expect((await h.call("GET", "/api/benchmarks/acme", null)).status).toBe(401);
    // Nothing of it changed.
    const still = h.server.benchmarks.get("acme", acme.id) as Benchmark;
    expect(still).toMatchObject({ name: "Build the zebra quartz importer", status: "active" });
    expect(still.cases.length).toBe(3);
    expect(h.server.benchmarks.runs("acme").length).toBe(1);
  });

  it("a session of another workspace cannot be made a case, by its id or by anyone", async () => {
    // Acme's admin asks for Beta's session: for Acme it does not exist.
    const fromAcme = await h.call("POST", "/api/benchmarks/acme/cases", "ana", {
      sessionId: "b1",
      benchmarkId: acme.id,
    });
    expect(fromAcme.status).toBe(404);
    expect((await h.call("GET", "/api/benchmarks/acme/session/b1", "ana")).status).toBe(404);
    // Beta's admin cannot put Acme's session into a benchmark of Beta's either.
    const fromBeta = await h.call("POST", "/api/benchmarks/beta/cases", "bo", { sessionId: "a1" });
    expect(fromBeta.status).toBe(404);
    expect(h.server.benchmarks.list("beta")).toEqual([]);
    // Nor reach Acme's benchmark through Beta's routes.
    expect((await h.call("GET", `/api/benchmarks/beta/${acme.id}`, "bo")).status).toBe(404);
    expect((await h.call("GET", `/api/benchmarks/beta/runs/${run.id}`, "bo")).status).toBe(404);
    expect(
      (await h.call("POST", `/api/benchmarks/beta/${acme.id}/run`, "bo", { targets: [{}] })).status,
    ).toBe(404);
    // Beta's own page is its own: empty, and it says what a member may do there.
    const own = (await h.call("GET", "/api/benchmarks/beta", "bo")).body as {
      benchmarks: unknown[];
      runs: unknown[];
      can: { manage: boolean };
    };
    expect(own).toMatchObject({ benchmarks: [], runs: [], can: { manage: true } });
  });

  it("a member of the workspace reads it and may not change it", async () => {
    expect((await h.call("GET", `/api/benchmarks/acme/${acme.id}`, "cy")).status).toBe(200);
    for (const [method, path, body] of [
      ["PUT", `/api/benchmarks/acme/${acme.id}`, { name: "x" }],
      ["POST", `/api/benchmarks/acme/${acme.id}/dismiss`, {}],
      ["POST", `/api/benchmarks/acme/${acme.id}/run`, { targets: [{}] }],
      ["POST", "/api/benchmarks/acme/cases", { sessionId: "a3" }],
    ] as [string, string, unknown][])
      expect([path, (await h.call(method, path, "cy", body)).status]).toEqual([path, 403]);
  });
});
