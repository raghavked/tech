/**
 * A rail names people, it does not list ids: each line of `GET /api/rail` carries its owner's
 * name where the server knows one, and a live line the approvals it waits on. Neither reaches
 * a person outside the workspace.
 */
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RailSummary } from "../src/railApi.js";
import { type Harness, harness, pause } from "./harness.js";

const P = "acme-main";

describe("the rail's lines name their owners", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await harness(new ScriptedModel());
    await h.workspace("Acme", "ana", ["bo"]);
    await h.workspace("Zeta", "zed");
    const ana = await h.join("ana", "Ana", P, "s-done", "Build a doubling helper");
    ana.send({ type: "directive", input: { text: "Build a doubling helper" } });
    await ana.wait(() =>
      ana.events().find((e) => e.kind === "agent.turn.ended" && e.payload.reason === "done"),
    );
    const bo = await h.join("bo", "Bo", P, "s-wait", "Ship the helper");
    bo.send({ type: "directive", input: { text: "Build a doubling helper and deploy it" } });
    await bo.waitKind("approval.requested");
    await pause(50);
  });
  afterAll(async () => {
    await h.close();
  });

  it("a line at rest and a live line both say whose they are; the live one counts what it waits on", async () => {
    const res = await h.call("GET", "/api/rail", "ana");
    expect(res.status).toBe(200);
    const lines = (res.body as RailSummary).projects[0]?.recent ?? [];
    const waiting = lines.find((l) => l.sessionId === "s-wait");
    const rested = lines.find((l) => l.sessionId === "s-done");
    expect(waiting).toMatchObject({ ownerId: "bo", ownerName: "Bo", phase: "waiting", pending: 1 });
    // A session at rest has no card: its owner is named as the server's own registry has
    // them (this harness made the workspace without a display name, so that is "ana").
    expect(rested).toMatchObject({ ownerId: "ana", ownerName: "ana", phase: "rested" });
    // Nothing waits on a session at rest: the field is absent, not zero.
    expect(rested && "pending" in rested).toBe(false);
  });

  it("a person outside the workspace reads no name of it", async () => {
    const res = await h.call("GET", "/api/rail", "zed");
    expect(res.status).toBe(200);
    expect((res.body as RailSummary).projects.map((p) => p.orgId)).toEqual(["zeta"]);
    for (const word of ["Ana", "Bo", "s-wait", "Ship the helper"])
      expect(res.text).not.toContain(word);
    // Nobody at all: not signed in.
    expect((await h.call("GET", "/api/rail", null)).status).toBe(401);
  });
});
