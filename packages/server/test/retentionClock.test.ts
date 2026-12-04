/**
 * Retention counts from a session's last event that is work. Opening a session to read it
 * writes a join and a leave; neither keeps the session past its time (governance.ts).
 */
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DAY_MS } from "../src/governance.js";
import { type Harness, harness, pause } from "./harness.js";

describe("retention and a session that is only looked at", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 1, 9, 0);
  let project = "";

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), { now: () => clock });
    await h.workspace("Acme", "ana", ["bo"]);
    project = (
      (await h.call("GET", "/api/workspaces", "ana")).body as {
        workspaces: { teams: { projects: { id: string }[] }[] }[];
      }
    ).workspaces[0]?.teams[0]?.projects[0]?.id as string;
    for (const id of ["looked-at", "worked-on"]) {
      const s = await h.join("ana", "Ana", project, id, id);
      s.send({ type: "directive", input: { text: `Build a ${id} helper` } });
      await s.waitKind("agent.turn.ended");
      s.ws.close();
    }
    await pause(50);
    expect(
      (await h.call("PUT", "/api/governance/acme/retention", "ana", { days: 30 })).status,
    ).toBe(200);
  });
  afterAll(() => h.close());

  it("deletes a session thirty days after its last work, though someone opened it the day before", async () => {
    // Twenty-nine days on: Bo opens one session and closes it; Ana adds a note to the other.
    clock += 29 * DAY_MS;
    const look = await h.join("bo", "Bo", project, "looked-at");
    expect(look.events().some((e) => e.kind === "participant.joined" && e.actor === "bo")).toBe(
      true,
    );
    look.ws.close();
    const work = await h.join("ana", "Ana", project, "worked-on");
    work.send({ type: "note", text: "still in use" });
    await work.waitKind("note.posted");
    work.ws.close();
    await pause(50);
    expect(h.server.governance.sweep()).toBe(0);
    // Thirty-one days after the work: the one that was only looked at is past its time. The
    // one a person wrote in two days ago is not.
    clock += 2 * DAY_MS;
    expect(h.server.governance.sweep()).toBe(1);
    expect(h.server.store.readLog("session", "looked-at")).toBeNull();
    expect(h.server.store.readLog("session", "worked-on")).not.toBeNull();
    // And that one goes thirty days after the note, not after the leave that followed it.
    clock += 27 * DAY_MS;
    expect(h.server.governance.sweep()).toBe(0);
    clock += 2 * DAY_MS;
    expect(h.server.governance.sweep()).toBe(1);
    expect(h.server.store.readLog("session", "worked-on")).toBeNull();
  });
});
