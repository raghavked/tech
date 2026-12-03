/**
 * The audit trail without a cap, an admin's acts as rows of it, and the legal hold
 * (governance.ts, auditApi.ts). Ana is Acme's admin, Bo and Cy are members; Zed is in another
 * workspace. The clock is the test's own, so retention's days can pass.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AuditRow, blankRow } from "../src/audit.js";
import { AUDIT_ROWS_CHUNK, DAY_MS, type HoldView, type RetentionView } from "../src/governance.js";
import { HenosisServer } from "../src/server.js";
import { FileStore } from "../src/store/index.js";
import { type Harness, harness, pause } from "./harness.js";

const KEY = "sk-ant-api03-ACMEACMEACMEACMEACMEACMEACMEACME-acme";
const G = (rest = "") => `/api/governance/acme${rest}`;
const row = (i: number): AuditRow =>
  blankRow({ id: `seed:${i}`, kind: "guard", orgId: "acme", at: 1_700_000_000_000 + i });

describe("recorded rows are added to and never dropped", () => {
  it("keeps more rows than the old cap of 20,000, in documents of 500", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-rows-"));
    const store = new FileStore(root);
    // A workspace with 20,500 recorded rows: 41 documents, as the server writes them.
    const total = 20_500;
    for (let n = 0; n * AUDIT_ROWS_CHUNK < total; n++)
      store.writeDoc(`audit-rows.acme.${n}`, {
        orgId: "acme",
        rows: Array.from({ length: AUDIT_ROWS_CHUNK }, (_, i) => row(n * AUDIT_ROWS_CHUNK + i)),
      });
    const server = new HenosisServer({
      root,
      store,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
    });
    expect(server.governance.recorded("acme")).toBe(total);
    const before = JSON.stringify(store.readDoc("audit-rows.acme.0"));
    server.governance.recordAdmin("acme", "ana", "role changed", "Bo made an admin");
    expect(server.governance.recorded("acme")).toBe(total + 1);
    // The oldest row is still the first, and one more row wrote one new document, no old one.
    const first = store.readDoc("audit-rows.acme.0") as { rows: AuditRow[] };
    expect(first.rows[0]?.id).toBe("seed:0");
    expect(JSON.stringify(first)).toBe(before);
    expect((store.readDoc("audit-rows.acme.41") as { rows: AuditRow[] }).rows).toHaveLength(1);
    // A second process, or the same one after a restart, reads every row back in order.
    server.governance.reload();
    const all = server.governance.allRows("acme");
    expect(all).toHaveLength(total + 1);
    expect(all[0]?.id).toBe("seed:0");
    expect(all.at(-1)).toMatchObject({ kind: "admin", outcome: "role changed" });
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("moves the rows of the old single document into documents of their own, once", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-rows-"));
    const store = new FileStore(root);
    store.writeDoc("audit-rows", {
      orgs: { acme: { rows: [row(1), row(2)], kept: [{ ...row(3), id: "gone:3" }] } },
    });
    const server = new HenosisServer({
      root,
      store,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
    });
    expect(server.governance.allRows("acme").map((r) => r.id)).toEqual([
      "seed:1",
      "seed:2",
      "gone:3",
    ]);
    // Nothing is in both places: the old document holds no rows any more.
    expect(store.readDoc("audit-rows")).toEqual({ orgs: {}, moved: true });
    expect((store.readDoc("audit-rows.acme.0") as { rows: AuditRow[] }).rows).toHaveLength(3);
    server.governance.reload();
    expect(server.governance.recorded("acme")).toBe(3);
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("an admin's acts are rows of the trail, and a legal hold stops deletion", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 30, 10, 0);
  let inviteToken = "";
  const rows = async (q = "") =>
    ((await h.call("GET", G(`/audit?limit=200${q}`), "ana")).body as { rows: AuditRow[] }).rows;
  const retention = async () =>
    ((await h.call("GET", G("/retention"), "ana")).body as { retention: RetentionView }).retention;
  const hold = async (user = "ana") =>
    ((await h.call("GET", G("/hold"), user)).body as { hold: HoldView }).hold;
  const say = async (user: string, project: string, session: string) => {
    const s = await h.join(user, user, project, session, session);
    expect(s.errors()).toEqual([]);
    const before = s.events().filter((e) => e.kind === "agent.turn.ended").length;
    s.send({ type: "directive", input: { text: "say hello", mode: "steer" } });
    await s.wait(() => s.events().filter((e) => e.kind === "agent.turn.ended").length > before);
    // Leaving is an event too, and an event moves a session's retention clock: it is let
    // land before the test's clock moves on.
    s.ws.close();
    await pause(60);
  };

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), {
      now: () => clock,
      checkKey: async () => ({ ok: true }),
      listModels: async () => [],
    });
    await h.workspace("Acme", "ana", ["bo", "cy"]);
    await h.workspace("Beta", "zed");
    await h.call("POST", "/api/workspaces/acme/projects", "ana", { name: "Ledger" });
  });
  afterAll(async () => {
    await h.close();
  });

  it("records keys, policy, limits, retention, invitations, removals and exports, and no secret", async () => {
    await h.call("PUT", "/api/workspaces/acme/model", "ana", { key: KEY });
    await h.call("DELETE", "/api/workspaces/acme/model", "ana");
    await h.call("PUT", "/api/workspaces/acme/providers/openai", "ana", {
      key: "sk-proj-OPENAIOPENAIOPENAIOPENAIOPENAI",
    });
    await h.call("POST", "/api/workspaces/acme/network/hosts", "ana", { host: "example.com" });
    await h.call("PUT", "/api/workspaces/acme/network", "ana", { mode: "open" });
    await h.call("PUT", G("/spend"), "ana", { workspace: { day: null, month: 9_000_000 } });
    await h.call("PUT", G("/retention"), "ana", { days: 30 });
    const made = await h.call("POST", "/api/workspaces/acme/invites", "ana", { role: "admin" });
    inviteToken = (made.body as { token: string; invite: { id: string } }).token;
    await h.call(
      "DELETE",
      `/api/workspaces/acme/invites/${(made.body as { invite: { id: string } }).invite.id}`,
      "ana",
    );
    await h.call("DELETE", "/api/workspaces/acme/members/cy", "ana");
    expect((await h.call("GET", G("/audit.csv"), "ana")).status).toBe(200);
    const acts = (await rows()).filter((r) => r.kind === "admin" || r.kind === "policy");
    const said = acts.map((r) => r.outcome);
    for (const act of [
      "workspace made",
      "member joined",
      "project added",
      "key connected",
      "key disconnected",
      "host allowed",
      "network policy set",
      "spend limits set",
      "retention set",
      "invitation made",
      "invitation withdrawn",
      "member removed",
      "trail exported",
    ])
      expect(said, act).toContain(act);
    // Every act names who did it and when; none holds a key, a token or an address.
    expect(acts.every((r) => r.askedBy.length === 1 && r.at === clock)).toBe(true);
    expect(acts.find((r) => r.outcome === "member removed")).toMatchObject({
      askedBy: [{ id: "ana" }],
      note: "cy removed from the workspace",
    });
    const text = JSON.stringify(acts);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(KEY.slice(-8));
    expect(text).not.toContain("OPENAIOPENAI");
    expect(text).not.toContain(inviteToken);
    // A member reads none of it, and another workspace's admin is told it does not exist.
    expect((await h.call("GET", G("/audit?agent=admin"), "bo")).status).toBe(403);
    expect((await h.call("GET", G("/audit?agent=admin"), "zed")).status).toBe(404);
    // Beta's trail holds Beta's acts alone.
    const beta = (
      (await h.call("GET", "/api/governance/beta/audit?agent=admin", "zed")).body as {
        rows: AuditRow[];
      }
    ).rows;
    expect(beta.map((r) => r.outcome)).toEqual(["workspace made"]);
  });

  it("exports the trail whole as a stream, or one page at a time", async () => {
    const all = (await h.call("GET", G("/audit.json"), "ana")).body as { rows: AuditRow[] };
    expect(all.rows.length).toBeGreaterThan(10);
    const res = await fetch(`${h.base}${G("/audit.json")}?limit=4&offset=2&user=ana`);
    expect(res.headers.get("x-henosis-next")).toBe("6");
    expect(Number(res.headers.get("x-henosis-total"))).toBeGreaterThanOrEqual(all.rows.length);
    const page = (await res.json()) as { rows: AuditRow[] };
    // An export is itself a row, so the next read has one more at the top: compare by id.
    expect(page.rows).toHaveLength(4);
    const ids = new Set(page.rows.map((r) => r.id));
    expect(ids.size).toBe(4);
    const csv = await fetch(`${h.base}${G("/audit.csv")}?limit=3&user=ana`);
    expect((await csv.text()).trim().split("\r\n")).toHaveLength(4);
    // The last page says there is no next.
    const last = await fetch(`${h.base}${G("/audit.json")}?limit=10000&user=ana`);
    expect(last.headers.get("x-henosis-next")).toBe("");
  });

  it("is placed and lifted by an admin only, with a reason, and both are in the trail", async () => {
    expect(await hold()).toEqual({ workspace: null, projects: [], canManage: true, sessions: 0 });
    // A member does not place one; a person outside is told the workspace does not exist.
    expect((await h.call("PUT", G("/hold"), "bo", { on: true, reason: "Matter 12" })).status).toBe(
      403,
    );
    expect((await h.call("PUT", G("/hold"), "zed", { on: true, reason: "Matter 12" })).status).toBe(
      404,
    );
    expect((await h.call("GET", G("/hold"), "zed")).status).toBe(404);
    // What is not a hold is refused in words.
    const noReason = await h.call("PUT", G("/hold"), "ana", { on: true });
    expect(noReason.status).toBe(400);
    expect((noReason.body as { error: string }).error).toBe(
      "Say why the hold is placed, in a few words: the matter or the request it answers.",
    );
    const extra = await h.call("PUT", G("/hold"), "ana", { on: true, reason: "x", forever: true });
    expect((extra.body as { error: string }).error).toContain('"forever" is not part of a hold');
    expect((await h.call("PUT", G("/hold"), "ana", { reason: "Matter 12" })).status).toBe(400);
    const nowhere = await h.call("PUT", G("/hold"), "ana", {
      project: "beta-main",
      on: true,
      reason: "Matter 12",
    });
    expect(nowhere.status).toBe(404);
    expect((await h.call("PUT", G("/hold"), "ana", { on: false })).status).toBe(404);
    // Placed on one project.
    const placed = await h.call("PUT", G("/hold"), "ana", {
      project: "acme-ledger",
      on: true,
      reason: "Matter 12, request of 30 November",
    });
    expect(placed.status).toBe(200);
    expect((placed.body as { hold: HoldView }).hold.projects).toEqual([
      {
        id: "acme-ledger",
        name: "Ledger",
        hold: { by: "ana", byName: "ana", at: clock, reason: "Matter 12, request of 30 November" },
      },
    ]);
    const again = await h.call("PUT", G("/hold"), "ana", {
      project: "acme-ledger",
      on: true,
      reason: "Again",
    });
    expect(again.status).toBe(409);
    expect((again.body as { error: string }).error).toBe(
      "A hold is already on the project Ledger, placed by ana on 2026-11-30.",
    );
    // A member learns that a hold exists, since it is their sessions it keeps; not who or why.
    expect((await hold("bo")).projects).toEqual([
      { id: "acme-ledger", name: "Ledger", hold: { by: "", byName: "", at: clock, reason: "" } },
    ]);
    expect((await rows("&agent=admin")).find((r) => r.outcome === "hold placed")).toMatchObject({
      askedBy: [{ id: "ana" }],
      projectId: "acme-ledger",
      note: "Legal hold placed on the project Ledger: Matter 12, request of 30 November",
    });
    // It lives in the policy document under its own field, beside the others.
    expect(h.server.store.readDoc("policy")).toMatchObject({
      hold: { acme: { projects: { "acme-ledger": { by: "ana" } } } },
      retention: { acme: { days: 30 } },
    });
  });

  it("keeps everything under a hold from retention and from an admin's delete, until it is lifted", async () => {
    await say("bo", "acme-ledger", "books");
    await say("bo", "acme-main", "notes");
    await h.call("PUT", G("/retention"), "ana", { days: 1 });
    clock += 3 * DAY_MS;
    // The sweep rides on the next request: it deletes what is past its time and leaves what
    // the hold keeps, and the page says how many sessions the hold is keeping.
    expect(await retention()).toMatchObject({ days: 1, due: 0, held: 1, exempt: 0 });
    expect((await hold()).sessions).toBe(1);
    expect(h.server.store.readLog("session", "notes")).toBeNull();
    expect(h.server.store.readLog("session", "books")).not.toBeNull();
    // An admin's own delete is refused too, in words that say what to do.
    const del = await h.call("POST", G("/sessions/books/delete"), "ana", { confirm: "books" });
    expect(del.status).toBe(409);
    expect((del.body as { error: string }).error).toBe(
      "This session is under a legal hold on its project. Nothing under a hold is deleted; an admin lifts the hold first, in Settings, Workspace.",
    );
    expect(h.server.store.readLog("session", "books")).not.toBeNull();
    // A hold on the workspace holds every project of it.
    await say("bo", "acme-main", "notes-two");
    await h.call("PUT", G("/hold"), "ana", { on: true, reason: "Audit of the year" });
    clock += 3 * DAY_MS;
    h.server.governance.sweep(clock);
    expect(h.server.store.readLog("session", "notes-two")).not.toBeNull();
    expect(await retention()).toMatchObject({ due: 0, held: 2 });
    const wide = await h.call("POST", G("/sessions/notes-two/delete"), "ana", {
      confirm: "notes-two",
    });
    expect((wide.body as { error: string }).error).toContain("a legal hold on the workspace");
    // Lifted, by an admin, with the row to show for it: the next sweep deletes what is due.
    expect((await h.call("PUT", G("/hold"), "bo", { on: false })).status).toBe(403);
    expect((await h.call("PUT", G("/hold"), "ana", { on: false, reason: "Closed" })).status).toBe(
      200,
    );
    expect(
      (await h.call("PUT", G("/hold"), "ana", { project: "acme-ledger", on: false })).status,
    ).toBe(200);
    expect(await hold()).toMatchObject({ workspace: null, projects: [], sessions: 0 });
    clock += 2 * 60 * 60 * 1000;
    expect(h.server.governance.sweep(clock)).toBe(2);
    expect(h.server.store.readLog("session", "books")).toBeNull();
    const lifted = (await rows("&agent=admin")).filter((r) => r.outcome === "hold lifted");
    expect(lifted.map((r) => r.note).sort()).toEqual([
      "Legal hold lifted from the project Ledger",
      "Legal hold lifted from the workspace: Closed",
    ]);
    // The deleted sessions' rows stay, emptied, as before.
    expect((await rows()).filter((r) => r.deleted).length).toBeGreaterThan(0);
  });
});
