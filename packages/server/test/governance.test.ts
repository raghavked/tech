/**
 * Governance (docs/26_governance.md): the audit trail, spend limits, the workspace export and
 * retention. Ana is Acme's admin; Bo, Cy and Dee are members (Cy is made a team lead); Zed is
 * in another workspace. The clock is the test's own, so a day can pass.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SerializedLog } from "@henosis/kernel";
import { type Model, type ModelRequest, type ModelResponse, ScriptedModel } from "@henosis/runner";
import { newDb } from "pg-mem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUDIT_CSV_COLUMNS, type AuditRow, csvCell, lineCounts } from "../src/audit.js";
import { DAY_MS, type RetentionView, type SpendView } from "../src/governance.js";
import type { Notification } from "../src/notify.js";
import { PRIVATE_TITLE } from "../src/privacy.js";
import { sessionDir } from "../src/storage.js";
import {
  FileStore,
  MirrorStore,
  type PgPool,
  PostgresStore,
  type Store,
} from "../src/store/index.js";
import { ownPart } from "../src/workspaceExport.js";
import { crc32, readZip, ZipWriter, zipName } from "../src/zip.js";
import { type Harness, harness, pause } from "./harness.js";

const P = "acme-main";
const USAGE = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 };
const KEY = "sk-ant-api03-ACMEACMEACMEACMEACMEACMEACMEACME-acme";

/** One file per session: a project's claims let one session write a path at a time. */
const fileOf = (req: ModelRequest) =>
  /salary/i.test(req.title) ? "notes/salary.md" : "notes/plan.md";

/** Reads, writes, remembers and fetches when told to write; asks to deploy when told to; else answers. */
const model: Model = {
  name: "probe-model",
  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (req.council) return new ScriptedModel().complete(req);
    const goal = req.intent.goal?.text ?? "";
    if (req.transcript.length === 0 && /^deploy/i.test(goal))
      return {
        text: "Asking to deploy.",
        toolCalls: [
          { id: `d${req.turn}`, name: "deploy", args: { env: "prod" }, risk: "irreversible" },
        ],
        done: false,
        usage: USAGE,
      };
    if (req.transcript.length === 0 && /^write/i.test(goal))
      return {
        text: "Writing the plan.",
        toolCalls: [
          { id: `r${req.turn}`, name: "workspace.read", args: { path: fileOf(req) }, risk: "read" },
          {
            id: `w${req.turn}`,
            name: "workspace.write",
            args: { path: fileOf(req), content: `one\ntwo\nturn ${req.turn}\n` },
            risk: "write",
          },
          {
            id: `m${req.turn}`,
            name: "memory.remember",
            args: { key: "plan.owner", content: "The plan is SECRET-PLAN-TEXT" },
            risk: "write",
          },
          {
            id: `f${req.turn}`,
            name: "web.fetch",
            args: { url: "https://example.com/spec" },
            risk: "read",
          },
        ],
        done: false,
        usage: USAGE,
      };
    return { text: "Done.", toolCalls: [], done: true, usage: USAGE };
  },
};

type Page = {
  rows: AuditRow[];
  total: number;
  next: number | null;
  standing: string;
  facets: { people: { id: string }[]; projects: { id: string }[] };
};

const G = (org: string, rest = "") => `/api/governance/${org}${rest}`;

/** The people as their sign-in would name them (the harness makes them by id alone). */
function named(h: Harness): void {
  const doc = h.server.store.readDoc("users") as { users: { id: string; name: string }[] };
  for (const u of doc.users) u.name = u.id.charAt(0).toUpperCase() + u.id.slice(1);
  h.server.store.writeDoc("users", doc);
  h.server.orgs.reload();
}

/** Say something in a session and wait for the turn it starts to end. */
async function turn(
  h: Harness,
  user: string,
  name: string,
  session: string,
  text: string,
  title?: string,
  project = P,
) {
  const s = await h.join(user, name, project, session, title);
  expect(s.errors()).toEqual([]);
  const before = s.events().filter((e) => e.kind === "agent.turn.ended").length;
  s.send({ type: "directive", input: { text, mode: "steer" } });
  await s.wait(() => s.events().filter((e) => e.kind === "agent.turn.ended").length > before);
  return s;
}

describe("the zip writer", () => {
  it("knows the CRC-32 of a known string and keeps names inside the archive", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    expect(zipName("../../etc/passwd")).toBe("etc/passwd");
    expect(zipName("/a//b/./c")).toBe("a/b/c");
  });

  it("writes entries that read back byte for byte, in the order they were added", async () => {
    const chunks: Buffer[] = [];
    const zip = new ZipWriter((c) => void chunks.push(c));
    await zip.add("README.txt", "hello\n");
    await zip.add("sessions/a/log.json", JSON.stringify({ events: [1, 2, 3] }));
    await zip.add("notes/café.md", "über");
    await zip.add("empty", Buffer.alloc(0));
    await zip.end();
    const back = readZip(Buffer.concat(chunks));
    expect([...back.keys()]).toEqual([
      "README.txt",
      "sessions/a/log.json",
      "notes/café.md",
      "empty",
    ]);
    expect(back.get("README.txt")?.toString()).toBe("hello\n");
    expect(back.get("notes/café.md")?.toString()).toBe("über");
    expect(back.get("empty")?.length).toBe(0);
    await expect(zip.add("late", "x")).rejects.toThrow(/closed/);
  });

  it("writes the zip64 records past 65,535 entries, and a changed byte is caught", async () => {
    const chunks: Buffer[] = [];
    const zip = new ZipWriter((c) => void chunks.push(c));
    for (let i = 0; i < 66_000; i++) await zip.add(`f/${i}`, String(i));
    await zip.end();
    const buf = Buffer.concat(chunks);
    const back = readZip(buf);
    expect(back.size).toBe(66_000);
    expect(back.get("f/65999")?.toString()).toBe("65999");
    // The first entry's data starts after its 30-byte header and its 3-byte name.
    buf[33] = (buf[33] as number) ^ 0xff;
    expect(() => readZip(buf)).toThrow(/checksum/);
  });
});

describe("the audit row's small parts", () => {
  it("counts the lines a write added and removed", () => {
    expect(lineCounts(null, "a\nb\n")).toEqual({ added: 2, removed: 0 });
    expect(lineCounts("a\nb\n", "a\nc\nd\n")).toEqual({ added: 2, removed: 1 });
    expect(lineCounts("a\n", null)).toEqual({ added: 0, removed: 1 });
    expect(lineCounts(undefined, "a")).toEqual({ added: null, removed: null });
  });

  it("writes a CSV cell no spreadsheet runs as a formula", () => {
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell('say "hi", twice')).toBe('"say ""hi"", twice"');
    expect(csvCell(12)).toBe("12");
    expect(csvCell(null)).toBe("");
  });

  it("takes one workspace's part of a document keyed by workspace either way", () => {
    expect(ownPart({ orgs: { acme: { a: 1 }, beta: { b: 2 } } }, "acme")).toEqual({ a: 1 });
    expect(ownPart({ egress: { acme: 1, beta: 2 }, guard: { beta: 3 } }, "acme")).toEqual({
      egress: 1,
    });
    expect(ownPart({ suites: [1, 2] }, "acme")).toBeUndefined();
  });
});

describe("deleteLog", () => {
  function memPool(db: ReturnType<typeof newDb>): PgPool {
    const { Pool } = db.adapters.createPg() as { Pool: new () => PgPool };
    return new Pool();
  }
  const log = (): SerializedLog =>
    ({
      version: 1,
      branches: [{ name: "main", parent: null, forkPoint: null, createdSeq: 0 }],
      events: {
        main: [
          {
            id: "a",
            prev: null,
            seq: 0,
            branch: "main",
            ts: 1,
            actor: "x",
            kind: "note.posted",
            payload: { text: "hi" },
          },
        ],
      },
    }) as unknown as SerializedLog;

  it("removes a log from the folder store and leaves the others", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-del-"));
    const store = new FileStore(root);
    store.writeLog("session", "s1", log());
    store.writeLog("session", "s2", log());
    store.deleteLog("session", "s1");
    expect(store.readLog("session", "s1")).toBeNull();
    expect(store.listLogs("session")).toEqual(["s2"]);
    // Deleting what is not there is nothing.
    store.deleteLog("session", "s1");
    expect(() => store.deleteLog("session", "../x")).toThrow(/bad session id/);
    rmSync(root, { recursive: true });
  });

  it("removes a log's events and branches from the database, through the mirror too", async () => {
    const db = newDb();
    const pg = new PostgresStore(memPool(db));
    await pg.ensureSchema();
    await pg.writeLog("session", "s1", log());
    await pg.writeLog("session", "s2", log());
    await pg.writeLog("ledger", "s1", log());
    await pg.deleteLog("session", "s1");
    expect(await pg.readLog("session", "s1")).toBeNull();
    expect(await pg.listLogs("session")).toEqual(["s2"]);
    expect(await pg.readLog("ledger", "s1")).not.toBeNull();
    const mirror = await MirrorStore.open(pg);
    mirror.deleteLog("session", "s2");
    expect(mirror.readLog("session", "s2")).toBeNull();
    await mirror.flush();
    expect(await pg.listLogs("session")).toEqual([]);
    // A store that cannot delete is given an empty log in its place.
    await pg.writeLog("session", "s3", log());
    const { deleteLog: _gone, ...rest } = {
      readLog: pg.readLog.bind(pg),
      writeLog: pg.writeLog.bind(pg),
      appendEvents: pg.appendEvents.bind(pg),
      listLogs: pg.listLogs.bind(pg),
      readDoc: pg.readDoc.bind(pg),
      writeDoc: pg.writeDoc.bind(pg),
      listDocs: pg.listDocs.bind(pg),
      close: async () => {},
      deleteLog: undefined,
    };
    const plain = await MirrorStore.open(rest as Store);
    plain.deleteLog("session", "s3");
    await plain.flush();
    expect(await pg.readLog("session", "s3")).toBeNull();
    await pg.close();
  });
});

describe("the audit trail", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 30, 10, 0);
  const audit = async (user: string, q = "") =>
    (await h.call("GET", G("acme", `/audit${q}`), user)).body as Page;

  beforeAll(async () => {
    h = await harness(model, { now: () => clock });
    await h.workspace("Acme", "ana", ["bo", "cy", "dee"]);
    await h.workspace("Beta", "zed");
    named(h);
    // Cy leads Acme's team and Bo and Dee are in it: a team that has members is worked in by
    // its members, so the people who run sessions here are placed in it.
    const users = h.server.store.readDoc("users") as {
      users: { id: string; teams: { teamId: string; role: string }[] }[];
    };
    const team = h.server.orgs.orgs.orgs.find((o) => o.id === "acme")?.teams[0]?.id as string;
    for (const u of users.users) {
      if (u.id === "cy") u.teams = [{ teamId: team, role: "lead" }];
      if (u.id === "bo" || u.id === "dee") u.teams = [{ teamId: team, role: "member" }];
    }
    h.server.store.writeDoc("users", users);
    h.server.orgs.reload();
    await turn(h, "bo", "Bo", "plan", "write the plan", "Launch plan");
    clock += 60_000;
    await turn(h, "zed", "Zed", "zed-work", "write the plan", "Zed's work", "beta-main");
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers the four questions for a turn, with its place in the log", async () => {
    const page = await audit("ana");
    expect(page.standing).toBe("admin");
    const row = page.rows.find((r) => r.kind === "turn" && r.sessionId === "plan") as AuditRow;
    // Which agent ran, on what, and when.
    expect(row).toMatchObject({
      agent: "Bo's agent",
      provider: "unrecorded",
      model: "probe-model",
      title: "Launch plan",
      projectId: P,
      branch: "main",
      turn: 1,
      outcome: "done",
      at: Date.UTC(2026, 10, 30, 10, 0),
      tokens: 240,
      spender: "bo",
      withheld: false,
      deleted: null,
    });
    // Who asked.
    expect(row.askedBy).toEqual([{ id: "bo", name: "Bo" }]);
    // What it touched: names and counts.
    expect(row.touched.files).toEqual(["notes/plan.md"]);
    expect(row.counts.filesRead).toBe(1);
    // What it changed: the file with its lines, the memory entry by its key.
    expect(row.changed.files).toEqual([
      { path: "notes/plan.md", added: 3, removed: 0, deleted: false },
    ]);
    expect(row.changed.memory).toEqual(["fact: plan.owner"]);
    expect(row.tools).toMatchObject({ "workspace.write": 1, "memory.remember": 1, "web.fetch": 1 });
    expect(row.actions).toEqual(expect.arrayContaining(["read", "write", "memory", "web"]));
    // A server of workspaces allows no host until an admin does: the refusal is in the row.
    expect(row.refused).toEqual(["example.com"]);
    expect(row.touched.hosts).toEqual([]);
    expect(row.destinations).toEqual(["example.com"]);
    // Never content.
    expect(JSON.stringify(page)).not.toContain("SECRET-PLAN-TEXT");
    expect(JSON.stringify(page)).not.toContain("turn 1\\n");
    // The log position proves it: the ids are the events' own.
    const log = h.server.projects
      .get(P)
      ?.hosts.get("plan")
      ?.session.log.serialize() as SerializedLog;
    const main = log.events.main ?? [];
    const first = main.find((e) => e.kind === "agent.turn.started");
    const last = main.find((e) => e.kind === "agent.turn.ended");
    expect(row.proof).toEqual({
      branch: "main",
      firstSeq: first?.seq,
      lastSeq: last?.seq,
      firstId: first?.id,
      lastId: last?.id,
    });
  });

  it("filters by time, person, agent, project, session, action, destination and change, and pages", async () => {
    await turn(h, "cy", "Cy", "cy-notes", "say hello", "Cy's notes");
    clock += 60_000;
    await turn(h, "bo", "Bo", "plan", "write the plan again");
    const all = await audit("ana");
    const turns = all.rows.filter((r) => r.kind === "turn");
    expect(turns.map((r) => `${r.sessionId}#${r.turn}`)).toEqual([
      "plan#2",
      "cy-notes#1",
      "plan#1",
    ]);
    // Cy's rows: her run, and the row of her joining (an admin's act is in the trail too).
    const cys = (await audit("ana", "?person=cy")).rows;
    expect(cys.filter((r) => r.kind === "turn").map((r) => r.sessionId)).toEqual(["cy-notes"]);
    expect(cys.filter((r) => r.kind !== "turn").map((r) => r.outcome)).toEqual(["member joined"]);
    expect((await audit("ana", "?session=plan")).total).toBe(2);
    // Of the agent's runs, the ones that changed something. (An admin's act is a change too,
    // so the trail now holds those rows beside the runs: the checks below ask for the runs.)
    expect(
      (await audit("ana", "?changed=1&agent=turn")).rows.every((r) => r.sessionId === "plan"),
    ).toBe(true);
    expect((await audit("ana", "?changed=1&agent=admin")).total).toBeGreaterThan(0);
    expect((await audit("ana", "?action=write")).total).toBe(2);
    expect((await audit("ana", "?action=command")).total).toBe(0);
    expect((await audit("ana", "?agent=turn")).total).toBe(3);
    expect((await audit("ana", "?agent=council")).total).toBe(0);
    expect((await audit("ana", `?project=${P}`)).total).toBe(3);
    expect((await audit("ana", "?project=nope")).total).toBe(0);
    // A destination is found whether it was reached or refused.
    expect((await audit("ana", "?dest=EXAMPLE")).total).toBe(2);
    expect((await audit("ana", "?dest=elsewhere")).total).toBe(0);
    const from = new Date(Date.UTC(2026, 10, 30, 10, 1, 30)).toISOString();
    expect(
      (await audit("ana", `?agent=turn&from=${from}`)).rows.map((r) => `${r.sessionId}#${r.turn}`),
    ).toEqual(["plan#2"]);
    expect((await audit("ana", "?to=2026-11-29")).total).toBe(0);
    expect((await audit("ana", "?agent=turn&to=2026-11-30")).total).toBe(3);
    // The second write changed one line of three.
    const again = all.rows.find((r) => r.sessionId === "plan" && r.turn === 2) as AuditRow;
    expect(again.changed.files).toEqual([
      { path: "notes/plan.md", added: 1, removed: 1, deleted: false },
    ]);
    // Paging.
    const one = await audit("ana", "?agent=turn&limit=2");
    expect(one.rows).toHaveLength(2);
    expect(one).toMatchObject({ total: 3, next: 2 });
    const two = await audit("ana", "?agent=turn&limit=2&offset=2");
    expect(two.rows.map((r) => r.id)).toEqual([turns[2]?.id]);
    expect(two.next).toBeNull();
    // The people filter offers everyone a row names: who ran an agent, and who made the
    // workspace, invited or joined (an admin's act names its person).
    expect(all.facets.people.map((p) => p.id).sort()).toEqual(["ana", "bo", "cy", "dee"]);
  });

  it("exports a query as CSV and as JSON", async () => {
    const csv = await h.call("GET", G("acme", "/audit.csv?session=plan"), "ana");
    expect(csv.status).toBe(200);
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe(AUDIT_CSV_COLUMNS.join(","));
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("Bo (bo)");
    expect(lines[1]).toContain("notes/plan.md (+1 -1)");
    expect(csv.text).not.toContain("SECRET-PLAN-TEXT");
    const res = await fetch(`${h.base}${G("acme", "/audit.csv")}?user=ana`);
    expect(res.headers.get("content-disposition")).toContain('filename="audit-acme.csv"');
    const js = await h.call("GET", G("acme", "/audit.json?person=cy"), "ana");
    expect(
      (js.body as { rows: AuditRow[] }).rows
        .filter((r) => r.kind === "turn")
        .map((r) => r.sessionId),
    ).toEqual(["cy-notes"]);
  });

  it("is read by admins, by a lead for their projects, and by nobody else", async () => {
    // A member who is neither: 403 on the trail, its exports, the verify and the workspace export.
    for (const path of ["/audit", "/audit.csv", "/audit.json", "/verify?all=1", "/export.zip"])
      expect((await h.call("GET", G("acme", path), "bo")).status, path).toBe(403);
    expect((await h.call("GET", G("acme"), "bo")).body).toEqual({
      standing: null,
      canAudit: false,
      canManage: false,
    });
    // A lead reads the projects they lead, and exports nothing of the workspace.
    const lead = await audit("cy");
    expect(lead.standing).toBe("lead");
    expect(lead.total).toBe(3);
    expect((await h.call("GET", G("acme", "/export.zip"), "cy")).status).toBe(403);
    expect((await h.call("PUT", G("acme", "/spend"), "cy", { workspace: { day: 5 } })).status).toBe(
      403,
    );
    // A project the lead does not lead is not theirs to read.
    h.server.orgs.createTeam("acme", "Finance");
    const finance = h.server.orgs.orgs.orgs.find((o) => o.id === "acme")?.teams[1]?.id as string;
    const books = h.server.orgs.createProject("acme", "Books", finance).id;
    const dee = await h.join("dee", "Dee", books, "ledger", "Ledger");
    dee.send({ type: "directive", input: { text: "say hello", mode: "steer" } });
    await dee.waitKind("agent.turn.ended");
    expect((await audit("ana", `?project=${books}`)).total).toBe(1);
    expect((await audit("cy", `?project=${books}`)).total).toBe(0);
    expect((await audit("cy")).rows.some((r) => r.projectId === books)).toBe(false);
    expect((await h.call("GET", G("acme", "/verify?session=ledger"), "cy")).status).toBe(404);
  });

  it("answers an outsider 404 on every route, and never holds another workspace's rows", async () => {
    const routes: [string, string, unknown?][] = [
      ["GET", ""],
      ["GET", "/audit"],
      ["GET", "/audit.csv"],
      ["GET", "/audit.json"],
      ["GET", "/verify?session=plan"],
      ["GET", "/verify?all=1"],
      ["GET", "/spend"],
      ["PUT", "/spend", { workspace: { day: 1 } }],
      ["GET", "/retention"],
      ["PUT", "/retention", { days: 1 }],
      ["GET", "/export.zip"],
      ["POST", "/sessions/plan/delete", { confirm: "plan" }],
    ];
    for (const [method, path, body] of routes) {
      const res = await h.call(method, G("acme", path), "zed", body);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.text).not.toContain("plan");
      // A workspace that does not exist answers the same.
      expect((await h.call(method, G("nowhere", path), "zed", body)).status).toBe(404);
    }
    expect((await h.call("GET", G("acme", "/audit"), null)).status).toBe(401);
    // Zed is Beta's admin: Beta's trail is Beta's rows only, and Acme's has none of Beta's.
    const beta = (await h.call("GET", G("beta", "/audit"), "zed")).body as Page;
    expect(beta.rows.every((r) => r.orgId === "beta")).toBe(true);
    expect(beta.rows.filter((r) => r.kind === "turn").map((r) => r.sessionId)).toEqual([
      "zed-work",
    ]);
    const acme = await audit("ana");
    expect(acme.rows.every((r) => r.orgId === "acme")).toBe(true);
    expect(JSON.stringify(acme)).not.toContain("zed");
    // Ana is not in Beta.
    expect((await h.call("GET", G("beta", "/audit"), "ana")).status).toBe(404);
    // Nothing changed for Acme.
    expect((await h.call("GET", G("acme", "/retention"), "ana")).body).toMatchObject({
      retention: { days: null },
    });
  });

  it("withholds a private session's names from an admin who is not on its list", async () => {
    const privacy = (user: string, body: unknown) =>
      h.call("PUT", `/api/projects/${P}/sessions/cy-secret/privacy`, user, body);
    expect((await privacy("cy", { private: true })).status).toBe(200);
    await turn(h, "cy", "Cy", "cy-secret", "write the plan", "Salary review");
    const row = (await audit("ana", "?session=cy-secret")).rows[0] as AuditRow;
    // That a run happened, by whom, on what model, its tokens and its place in the log.
    expect(row).toMatchObject({
      withheld: true,
      title: PRIVATE_TITLE,
      model: "probe-model",
      tokens: 240,
      askedBy: [{ id: "cy", name: "Cy" }],
    });
    expect(row.proof?.firstId).toMatch(/^[0-9a-f]{64}$/);
    // Nothing that names a file, a memory entry or a tool.
    expect(row.touched.files).toEqual([]);
    expect(row.changed.files).toEqual([]);
    expect(row.changed.memory).toEqual([]);
    expect(row.tools).toEqual({});
    expect(row.counts).toMatchObject({ filesRead: 1, filesChanged: 1, memoryWritten: 1 });
    const text = JSON.stringify(await audit("ana"));
    expect(text).not.toContain("Salary review");
    expect(
      (await h.call("GET", G("acme", "/audit.csv?session=cy-secret"), "ana")).text,
    ).not.toContain("notes/salary.md");
    // Its owner, a lead, reads it whole.
    const own = (await audit("cy", "?session=cy-secret")).rows[0] as AuditRow;
    expect(own).toMatchObject({ withheld: false, title: "Salary review" });
    expect(own.changed.files.map((f) => f.path)).toEqual(["notes/salary.md"]);
    // On the list, the admin reads it too.
    expect((await privacy("cy", { private: true, shared: ["ana"] })).status).toBe(200);
    expect((await audit("ana", "?session=cy-secret")).rows[0]).toMatchObject({ withheld: false });
  });

  it("recomputes a session's hash chain, and says when a log was changed", async () => {
    const one = (await h.call("GET", G("acme", "/verify?session=plan"), "ana")).body as {
      result: { ok: boolean; events: number; branches: number };
    };
    expect(one.result).toMatchObject({ sessionId: "plan", ok: true, branches: 1, problem: null });
    expect(one.result.events).toBeGreaterThan(10);
    const all = (await h.call("GET", G("acme", "/verify?all=1"), "ana")).body as {
      checked: number;
      intact: number;
      broken: unknown[];
    };
    expect(all).toMatchObject({ checked: 4, intact: 4, broken: [] });
    expect((await h.call("GET", G("acme", "/verify?all=1&person=cy"), "ana")).body).toMatchObject({
      checked: 2,
    });
    expect((await h.call("GET", G("acme", "/verify?session=nope"), "ana")).status).toBe(404);
    // Somebody edits a stored log by hand: the session is closed, a word is changed, and it is read again.
    h.server.projects.get(P)?.closeSession("cy-notes");
    const log = h.server.store.readLog("session", "cy-notes") as SerializedLog;
    const said = (log.events.main ?? []).find((e) => e.kind === "directive.submitted");
    (said as { payload: { input: { text: string } } }).payload.input.text = "say goodbye";
    h.server.store.writeLog("session", "cy-notes", log);
    const broken = (await h.call("GET", G("acme", "/verify?session=cy-notes"), "ana")).body as {
      result: { ok: boolean; problem: { reason: string; seq: number } };
    };
    expect(broken.result.ok).toBe(false);
    expect(broken.result.problem).toMatchObject({ reason: "bad hash", seq: said?.seq });
    expect((await h.call("GET", G("acme", "/verify?all=1"), "ana")).body).toMatchObject({
      checked: 4,
      intact: 3,
    });
  });
});

describe("spend limits", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 30, 10, 0);
  const spend = async (user: string) =>
    ((await h.call("GET", G("acme", "/spend"), user)).body as { spend: SpendView }).spend;
  const inbox = (user: string) =>
    (h.server.notifier.list(user) as Notification[]).filter((n) => n.tag.startsWith("spend:"));
  const ended = (s: Awaited<ReturnType<Harness["join"]>>) =>
    s
      .events()
      .filter((e) => e.kind === "agent.turn.ended")
      .map((e) => e.payload);

  beforeAll(async () => {
    h = await harness(model, { now: () => clock });
    await h.workspace("Acme", "ana", ["bo", "cy"]);
    await h.workspace("Beta", "zed");
    named(h);
  });
  afterAll(async () => {
    await h.close();
  });

  it("is set by an admin only, in tokens, and refuses what is not a limit", async () => {
    expect((await h.call("PUT", G("acme", "/spend"), "bo", { person: { day: 300 } })).status).toBe(
      403,
    );
    expect(
      (await h.call("PUT", G("acme", "/spend"), "ana", { person: { day: "lots" } })).status,
    ).toBe(400);
    expect((await h.call("PUT", G("acme", "/spend"), "ana", { person: { day: -1 } })).status).toBe(
      400,
    );
    const set = await h.call("PUT", G("acme", "/spend"), "ana", {
      person: { day: 300, month: null },
      people: { cy: { day: 5000, month: null } },
    });
    expect(set.status).toBe(200);
    expect((set.body as { spend: SpendView }).spend.policy).toEqual({
      workspace: { day: null, month: null },
      person: { day: 300, month: null },
      people: { cy: { day: 5000, month: null } },
      providers: {},
      teams: {},
      projects: {},
    });
    // It lives in the policy document under its own field, beside the others.
    expect(h.server.store.readDoc("policy")).toMatchObject({
      spend: { acme: { person: { day: 300 } } },
    });
    // Setting it is in the trail.
    const rows = ((await h.call("GET", G("acme", "/audit?agent=policy"), "ana")).body as Page).rows;
    expect(rows[0]).toMatchObject({ note: "Spend limits changed", askedBy: [{ id: "ana" }] });
  });

  it("stops a capped person's turn with a sentence, once, and leaves another person's alone", async () => {
    // Bo's first turn fits: two calls of 120 tokens. It crosses 80 % of 300, which is told once.
    const bo = await turn(h, "bo", "Bo", "bo-work", "say hello");
    expect(ended(bo).at(-1)).toMatchObject({ reason: "done" });
    // The scripted model has no price, so there is no cost to estimate.
    expect((await spend("bo")).mine.day).toEqual({ limit: 300, used: 120, cost: null });
    await turn(h, "bo", "Bo", "bo-work", "write the plan");
    expect((await spend("bo")).mine.day.used).toBe(360);
    expect(inbox("bo").map((n) => n.title)).toEqual([
      "Bo has used 80% of today's limit of 300 tokens.",
    ]);
    // The next turn is refused before the model is called: it ends as an error with the sentence.
    await turn(h, "bo", "Bo", "bo-work", "say hello again");
    expect(ended(bo).at(-1)).toEqual({
      turn: 3,
      reason: "error",
      summary:
        "Bo has reached today's limit of 300 tokens. An admin can raise it in Settings, Workspace.",
    });
    expect((await spend("bo")).mine.day.used).toBe(360);
    // Nothing is retried in a loop: no further turn starts by itself.
    await pause(150);
    expect(bo.events().filter((e) => e.kind === "agent.turn.started")).toHaveLength(3);
    // The person and the admin are told once, however often it is refused.
    await turn(h, "bo", "Bo", "bo-work", "and again");
    const told = (u: string) => inbox(u).filter((n) => n.verb === "reached");
    expect(told("bo")).toHaveLength(1);
    expect(told("ana")).toHaveLength(1);
    expect(told("bo")[0]?.title).toBe("Bo reached a spend limit of 300 tokens.");
    expect(told("cy")).toHaveLength(0);
    // Cy, with a limit of her own, works on.
    const cy = await turn(h, "cy", "Cy", "cy-work", "write the plan");
    expect(ended(cy).at(-1)).toMatchObject({ reason: "done" });
    // The admin reads everyone against their limit; a member, themselves.
    const view = await spend("ana");
    expect(view.people.find((p) => p.id === "bo")).toMatchObject({
      day: { limit: 300, used: 360 },
      own: false,
    });
    expect(view.people.find((p) => p.id === "cy")).toMatchObject({
      day: { limit: 5000, used: 240 },
      own: true,
    });
    expect(view.workspace.day.used).toBe(600);
    expect(view.providers.map((p) => p.provider)).toEqual(["unrecorded"]);
    const mine = await spend("bo");
    expect(mine.people).toEqual([]);
    expect(mine.policy.people).toEqual({});
    expect(mine.canManage).toBe(false);
  });

  it("rebuilds the period's totals from the logs", async () => {
    // A server that starts again holds no counters: the first look folds the audit rows. What
    // the logs do not hold (the time of each turn, the rows with no log) is read from the store.
    const before = h.server.governance.allRows("acme").map((r) => [r.id, r.at, r.tokens]);
    expect(before.every(([, at]) => typeof at === "number")).toBe(true);
    h.server.governance.reload();
    expect(h.server.governance.allRows("acme").map((r) => [r.id, r.at, r.tokens])).toEqual(before);
    expect(Object.keys(h.server.store.readDoc("audit") as object)).toEqual(["orgs"]);
    // Recorded rows live in documents of their own, 500 to a document, never dropped.
    const kept = h.server.store.readDoc("audit-rows.acme.0") as { orgId: string; rows: AuditRow[] };
    expect(kept.orgId).toBe("acme");
    expect(kept.rows.map((r) => r.kind)).toContain("policy");
    expect(h.server.store.readDoc("audit-rows")).toBeNull();
    const view = await spend("ana");
    expect(view.workspace.day.used).toBe(600);
    expect(view.people.find((p) => p.id === "bo")?.day.used).toBe(360);
  });

  it("stops everyone at the workspace's limit, and a new day lifts it", async () => {
    await h.call("PUT", G("acme", "/spend"), "ana", { workspace: { day: 600, month: 100_000 } });
    const cy = await turn(h, "cy", "Cy", "cy-work", "say hello");
    expect(ended(cy).at(-1)).toMatchObject({
      reason: "error",
      summary:
        "The workspace has reached today's limit of 600 tokens. An admin can raise it in Settings, Workspace.",
    });
    const ana = await turn(h, "ana", "Ana", "ana-work", "say hello");
    expect(ended(ana).at(-1)).toMatchObject({ reason: "error" });
    // Another workspace is not this one.
    const zed = await h.join("zed", "Zed", "beta-main", "zed-work");
    zed.send({ type: "directive", input: { text: "say hello", mode: "steer" } });
    expect((await zed.waitKind("agent.turn.ended")).payload).toMatchObject({ reason: "done" });
    // Midnight UTC passes.
    clock += DAY_MS;
    const next = await spend("ana");
    expect(next.day).toBe("2026-12-01");
    expect(next.workspace.day.used).toBe(0);
    expect(next.workspace.month).toEqual({ limit: 100_000, used: 0, cost: null });
    await turn(h, "bo", "Bo", "bo-work", "a new day");
    expect(ended(await h.join("bo", "Bo", P, "bo-work")).at(-1)).toMatchObject({ reason: "done" });
    expect((await spend("bo")).mine.day.used).toBe(120);
  });

  it("stops a provider at its own limit", async () => {
    await h.call("PUT", G("acme", "/spend"), "ana", {
      workspace: { day: null, month: null },
      person: { day: null, month: null },
      providers: { unrecorded: { day: 100, month: null } },
    });
    const cy = await turn(h, "cy", "Cy", "cy-work", "say hello");
    expect(ended(cy).at(-1)).toMatchObject({
      reason: "error",
      summary:
        "The workspace has reached today's limit on unrecorded of 100 tokens. An admin can raise it in Settings, Workspace.",
    });
    await h.call("PUT", G("acme", "/spend"), "ana", { providers: {} });
  });
});

describe("spend limits on a workspace's own key: councils, the desk and skill drafts", () => {
  let h: Harness;
  const clock = Date.UTC(2026, 10, 30, 10, 0);
  let calls = 0;
  const said: string[] = [];

  beforeAll(async () => {
    h = await harness(new ScriptedModel(), {
      now: () => clock,
      checkKey: async () => ({ ok: true }),
      listModels: async () => [],
      buildKeyed: (_key, id) => ({
        name: id,
        provider: "anthropic",
        async complete(req: ModelRequest) {
          calls++;
          const res = await new ScriptedModel().complete(req);
          return {
            ...res,
            ...(req.system
              ? { text: "The staging database is Postgres 16. [1]", toolCalls: [] }
              : {}),
            usage: { input: 90, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        },
      }),
      log: (line) => said.push(line),
    });
    await h.workspace("Acme", "ana", ["bo"]);
    named(h);
    expect((await h.call("PUT", "/api/workspaces/acme/model", "ana", { key: KEY })).status).toBe(
      200,
    );
    h.server.memory("acme").remember({
      scope: { orgId: "acme" },
      kind: "fact",
      key: "db.staging",
      content: "The staging database is Postgres 16 on the host pg-staging.",
      attribution: { userId: "bo", userName: "Bo" },
    });
  });
  afterAll(async () => {
    await h.close();
  });

  const spend = async (user: string) =>
    ((await h.call("GET", G("acme", "/spend"), user)).body as { spend: SpendView }).spend;
  const ask = async (user: string) =>
    (
      await h.call("POST", "/api/desk/acme/ask", user, {
        question: "What is the staging database?",
      })
    ).body as { by: string; found: boolean };
  const convene = async (user: string, name: string, task: string) => {
    const s = await h.chat(user, name, "acme");
    s.send({ type: "chat.create", name: `room ${task}`, members: [] });
    const made = await s.wait(() =>
      s.events().find((e) => e.kind === "group.created" && e.payload.name === `room ${task}`),
    );
    s.send({
      type: "chat.council.convene",
      groupId: made.payload.groupId,
      task,
      members: [
        { kind: "agent", userId: user, profileId: `agent:${user}`, name: `${name}'s agent` },
      ],
    });
    return s;
  };

  it("counts a desk answer, a council answer and a skill draft against the person", async () => {
    expect(await ask("ana")).toMatchObject({ by: "model", found: true });
    expect((await spend("ana")).mine.day.used).toBe(100);
    const s = await convene("bo", "Bo", "Pick a queue");
    await s.waitKind("council.synthesised");
    const bo = (await spend("bo")).mine.day.used;
    expect(bo).toBeGreaterThanOrEqual(200);
    // What the server hands the skill watcher to draft with.
    const watcher = h.server.skillWatcher as unknown as {
      deps: { modelFor: (orgId: string, from: unknown) => Model | null };
    };
    const session = (await h.join("bo", "Bo", P, "taught")).errors();
    expect(session).toEqual([]);
    const from = {
      orgId: "acme",
      projectId: P,
      sessionId: "taught",
      session: h.server.projects.get(P)?.hosts.get("taught")?.session,
    };
    const writer = watcher.deps.modelFor("acme", from) as Model;
    await writer.complete({ ...REQ, system: "Write a SKILL.md" });
    expect((await spend("bo")).mine.day.used).toBe(bo + 100);
    // Each is a row of the trail: who asked, on which provider and model, how many tokens.
    const rows = ((await h.call("GET", G("acme", "/audit?limit=200"), "ana")).body as Page).rows;
    expect(rows.find((r) => r.kind === "desk")).toMatchObject({
      agent: "Desk",
      provider: "anthropic",
      tokens: 100,
      askedBy: [{ id: "ana", name: "Ana" }],
      outcome: "answered by the model",
      note: "Read 1 source of the record",
    });
    const council = rows.filter((r) => r.kind === "council");
    expect(council.length).toBeGreaterThanOrEqual(2);
    expect(council[0]).toMatchObject({
      agent: "Bo's agent",
      provider: "anthropic",
      tokens: 100,
      askedBy: [{ id: "bo", name: "Bo" }],
      spender: "bo",
      at: clock,
    });
    expect(rows.find((r) => r.kind === "skill-draft")).toMatchObject({
      agent: "Skill writer",
      tokens: 100,
      spender: "bo",
      sessionId: "taught",
    });
    // The provider's total is all of it.
    const view = await spend("ana");
    expect(view.providers).toEqual([
      {
        provider: "anthropic",
        // The keyed model in this test has a list price, so its tokens carry an estimate.
        day: { limit: null, used: view.workspace.day.used, cost: view.workspace.day.cost },
        month: {
          limit: null,
          used: view.workspace.month.used,
          cost: view.workspace.month.cost,
        },
      },
    ]);
  });

  it("stops a capped person's desk answer, council and skill draft before the model is called", async () => {
    await h.call("PUT", G("acme", "/spend"), "ana", { person: { day: 100, month: null } });
    const before = calls;
    // The desk answers from the record instead: no model call.
    expect(await ask("ana")).toMatchObject({ by: "record", found: true });
    expect(said.join("\n")).toContain("Ana has reached today's limit of 100 tokens");
    // A council whose only member is refused ends with the sentence.
    const s = await convene("bo", "Bo", "Pick a cache");
    const ended = await s.wait(() =>
      s
        .events()
        .find((e) => e.kind === "council.concluded" && String(e.payload.summary).includes("limit")),
    );
    expect(ended.payload).toMatchObject({
      outcome: "abandoned",
      summary:
        "the host stopped: Bo has reached today's limit of 100 tokens. An admin can raise it in Settings, Workspace.",
    });
    const watcher = h.server.skillWatcher as unknown as {
      deps: { modelFor: (orgId: string, from: unknown) => Model | null };
    };
    const writer = watcher.deps.modelFor("acme", {
      orgId: "acme",
      projectId: P,
      sessionId: "taught",
      session: h.server.projects.get(P)?.hosts.get("taught")?.session,
    }) as Model;
    await expect(writer.complete({ ...REQ, system: "Write a SKILL.md" })).rejects.toThrow(
      "Bo has reached today's limit of 100 tokens.",
    );
    expect(calls).toBe(before);
  });
});

const REQ: ModelRequest = {
  title: "t",
  intent: {
    goal: null,
    steers: {},
    constraints: [],
    control: "running",
    interrupt: false,
    contendedScopes: [],
  },
  intentText: "",
  planFirst: false,
  plan: null,
  needsPlan: false,
  history: [],
  files: [],
  transcript: [],
  tools: [],
  turn: 0,
  newDirectives: [],
};

describe("the workspace export and retention", () => {
  let h: Harness;
  let clock = Date.UTC(2026, 10, 30, 10, 0);
  let token = "";
  let boPlan: Awaited<ReturnType<Harness["join"]>>;
  const audit = async (user: string, q = "") =>
    (await h.call("GET", G("acme", `/audit${q}`), user)).body as Page;
  const retention = async (user = "ana") =>
    ((await h.call("GET", G("acme", "/retention"), user)).body as { retention: RetentionView })
      .retention;

  beforeAll(async () => {
    h = await harness(model, {
      now: () => clock,
      checkKey: async () => ({ ok: true }),
      listModels: async () => [],
      buildKeyed: () => ({
        name: "probe-model",
        complete: (req: ModelRequest) => model.complete(req),
      }),
    });
    await h.workspace("Acme", "ana", ["bo", "cy"]);
    await h.workspace("Beta", "zed");
    named(h);
    expect((await h.call("PUT", "/api/workspaces/acme/model", "ana", { key: KEY })).status).toBe(
      200,
    );
    token = (
      (await h.call("POST", "/api/workspaces/acme/invites", "ana", { role: "member" })).body as {
        token: string;
      }
    ).token;
    boPlan = await turn(h, "bo", "Bo", "plan", "write the plan", "Launch plan");
    expect(
      (
        await h.call("PUT", `/api/projects/${P}/sessions/cy-secret/privacy`, "cy", {
          private: true,
        })
      ).status,
    ).toBe(200);
    await turn(h, "cy", "Cy", "cy-secret", "write the plan", "Salary review");
    await turn(h, "zed", "Zed", "zed-work", "write the plan", "Zed's work", "beta-main");
    h.server.skills.create(
      "acme",
      {
        name: "release-notes",
        description: "How we write release notes",
        body: "1. Read the diff.\n",
      },
      { id: "ana", name: "Ana" },
      "active",
    );
    h.server.store.writeDoc("benchmarks", {
      orgs: { acme: { suites: ["acme-suite"] }, beta: { suites: ["BETA-ONLY-SUITE"] } },
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it("gives an admin one archive of everything the workspace created, and no secret", async () => {
    const res = await fetch(`${h.base}${G("acme", "/export.zip")}?user=ana`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain("henosis-acme-2026-11-30.zip");
    const buf = Buffer.from(await res.arrayBuffer());
    const zip = readZip(buf);
    const names = [...zip.keys()];
    const read = (name: string) => (zip.get(name) as Buffer).toString("utf8");
    for (const name of [
      "README.txt",
      "workspace.json",
      "people.json",
      "policy.json",
      "connectors.json",
      `projects/${P}/ledger.json`,
      `sessions/${P}/plan/log.json`,
      `sessions/${P}/plan/export.md`,
      `sessions/${P}/plan/files/main/notes/plan.md`,
      "sessions/withheld.json",
      "chat/log.json",
      "memory/log.json",
      "skills/bundle.json",
      "skills/release-notes/SKILL.md",
      "skills/skills.json",
      "benchmarks.json",
      "audit/audit.csv",
      "audit/audit.json",
    ])
      expect(names, name).toContain(name);
    // The log is the stored log, every branch, and it still verifies link by link.
    const live = h.server.projects.get(P)?.hosts.get("plan")?.session.log.serialize();
    expect(JSON.parse(read(`sessions/${P}/plan/log.json`))).toEqual(
      JSON.parse(JSON.stringify(live)),
    );
    expect(read(`sessions/${P}/plan/files/main/notes/plan.md`)).toBe("one\ntwo\nturn 1\n");
    expect(read(`sessions/${P}/plan/export.md`)).toContain("Launch plan");
    expect(read("skills/release-notes/SKILL.md")).toContain("name: release-notes");
    expect(
      JSON.parse(read("people.json"))
        .map((p: { id: string }) => p.id)
        .sort(),
    ).toEqual(["ana", "bo", "cy"]);
    expect(read("audit/audit.csv").split("\r\n")[0]).toBe(AUDIT_CSV_COLUMNS.join(","));
    // Benchmarks: this workspace's part only.
    expect(JSON.parse(read("benchmarks.json"))).toEqual({ suites: ["acme-suite"] });
    // A private session the admin is not on the list of is named, and not included.
    expect(JSON.parse(read("sessions/withheld.json"))).toEqual([
      { projectId: P, sessionId: "cy-secret", ownerId: "cy" },
    ]);
    expect(names.some((n) => n.includes("cy-secret/"))).toBe(false);
    const whole = buf.toString("latin1");
    expect(whole).not.toContain("Salary review");
    expect(read("README.txt")).toContain("1 private session is not included");
    // No secret: not the model key, not the invitation token, nothing of another workspace.
    expect(whole).not.toContain(KEY);
    expect(whole).not.toContain(KEY.slice(-12));
    expect(whole).not.toContain(token);
    expect(whole).not.toContain("zed-work");
    expect(whole).not.toContain("BETA-ONLY-SUITE");
    // The export is itself in the trail.
    const row = (await audit("ana", "?agent=export")).rows[0] as AuditRow;
    expect(row).toMatchObject({
      kind: "export",
      askedBy: [{ id: "ana", name: "Ana" }],
      note: "Exported the workspace: 1 sessions, 1 private left out",
      at: clock,
    });
    // A member exports their own session, as before, and not the workspace.
    expect((await h.call("GET", G("acme", "/export.zip"), "bo")).status).toBe(403);
    expect((await h.call("GET", "/api/sessions/plan/export.md", "bo")).status).toBe(200);
  });

  it("keeps everything until a workspace sets a retention, and says what the sweep will do", async () => {
    expect(await retention()).toMatchObject({ days: null, nextSweepAt: null, due: 0, sessions: 2 });
    expect(h.server.governance.sweep()).toBe(0);
    expect((await h.call("PUT", G("acme", "/retention"), "bo", { days: 30 })).status).toBe(403);
    expect((await h.call("PUT", G("acme", "/retention"), "ana", { days: 0 })).status).toBe(400);
    expect((await h.call("PUT", G("acme", "/retention"), "ana", { days: 1.5 })).status).toBe(400);
    expect((await h.call("PUT", G("acme", "/retention"), "ana", { days: 30 })).status).toBe(200);
    expect(h.server.store.readDoc("policy")).toMatchObject({ retention: { acme: { days: 30 } } });
    // A member reads the setting, since it is their sessions it deletes.
    expect(await retention("bo")).toMatchObject({ days: 30, canManage: false });
    expect((await audit("ana", "?agent=policy")).rows[0]?.note).toBe(
      "Retention set: sessions are deleted 30 days after their last event",
    );
  });

  it("deletes a session past its time, keeps one that still waits, and leaves the row emptied", async () => {
    // A release gate waits in a second session of Bo's.
    const gate = await h.join("bo", "Bo", P, "release", "Release");
    gate.send({ type: "directive", input: { text: "deploy the release", mode: "steer" } });
    await gate.waitKind("approval.requested");
    const usedBefore = (
      (await h.call("GET", `/api/usage?org=acme`, "ana")).body as {
        totals: { input: number; output: number };
      }
    ).totals;
    const dir = sessionDir(h.root, "plan");
    expect(existsSync(join(dir, "blobs"))).toBe(true);
    // Twenty-nine days on, nothing is due.
    clock += 29 * DAY_MS;
    expect(h.server.governance.sweep()).toBe(0);
    // Thirty-one days on, all three are past their time: two are due, the one with the open
    // approval is kept.
    clock += 2 * DAY_MS;
    expect(h.server.governance.retentionView("acme", true)).toMatchObject({
      due: 2,
      exempt: 1,
      sessions: 3,
    });
    // Where no timer lives between requests the sweep rides a request, once per interval.
    expect(await retention()).toMatchObject({ due: 0, exempt: 1, sessions: 1 });
    // Bo still had the session open: his socket is told, and lets go.
    expect(boPlan.errors()).toContain("This session was deleted.");
    expect(h.server.store.readLog("session", "plan")).toBeNull();
    expect(h.server.store.readLog("session", "cy-secret")).toBeNull();
    expect(h.server.store.readLog("session", "release")).not.toBeNull();
    expect(existsSync(dir)).toBe(false);
    expect(h.server.projects.get(P)?.hosts.has("plan")).toBe(false);
    // The black box still says a run happened: when, who asked, on what, how many tokens, where
    // in the log; nothing that names a file.
    const rows = (await audit("ana", "?session=plan")).rows;
    const kept = rows.find((r) => r.kind === "turn") as AuditRow;
    expect(kept).toMatchObject({
      title: null,
      model: "probe-model",
      tokens: 240,
      askedBy: [{ id: "bo", name: "Bo" }],
      deleted: { reason: "retention", by: null, at: clock },
    });
    expect(kept.proof?.firstId).toMatch(/^[0-9a-f]{64}$/);
    expect(kept.changed.files).toEqual([]);
    expect(kept.touched.files).toEqual([]);
    expect(kept.counts.filesChanged).toBe(1);
    expect(JSON.stringify(rows)).not.toContain("notes/plan.md");
    expect(JSON.stringify(rows)).not.toContain("Launch plan");
    // The delete is a row of its own.
    expect(rows.find((r) => r.kind === "delete")).toMatchObject({
      agent: "Retention",
      outcome: "deleted",
      note: "Deleted under retention on 2026-12-31",
    });
    const csv = (await h.call("GET", G("acme", "/audit.csv?session=plan"), "ana")).text;
    expect(csv).toContain("deleted under retention on 2026-12-31");
    // Usage keeps its totals; search finds nothing of it.
    const usedAfter = (
      (await h.call("GET", `/api/usage?org=acme`, "ana")).body as {
        totals: { input: number; output: number };
      }
    ).totals;
    expect(usedAfter.input + usedAfter.output).toBeGreaterThanOrEqual(
      usedBefore.input + usedBefore.output,
    );
    const found = (await h.call("GET", "/api/search?q=Launch+plan&org=acme", "ana")).body as {
      results?: unknown[];
      groups?: unknown[];
    };
    expect(JSON.stringify(found)).not.toContain("notes/plan.md");
    // A second look inside the hour does nothing; the same store read again holds the same.
    expect(h.server.governance.sweep()).toBe(0);
    expect(await retention()).toMatchObject({ due: 0, exempt: 1, sessions: 1 });
  });

  it("lets an admin delete one session now, with its id typed, and records who did", async () => {
    await turn(h, "cy", "Cy", "scratch", "say hello", "Scratch");
    const del = (user: string, confirm: string, id = "scratch") =>
      h.call("POST", G("acme", `/sessions/${id}/delete`), user, { confirm });
    expect((await del("bo", "scratch")).status).toBe(403);
    expect((await del("cy", "scratch")).status).toBe(403);
    const wrong = await del("ana", "Scratch");
    expect(wrong.status).toBe(400);
    expect((wrong.body as { error: string }).error).toBe("Type the session's id to delete it.");
    expect((await del("ana", "nope", "nope")).status).toBe(404);
    // A session of another workspace is not this workspace's to delete.
    expect((await del("ana", "zed-work", "zed-work")).status).toBe(404);
    expect(h.server.store.readLog("session", "zed-work")).not.toBeNull();
    expect((await del("ana", "scratch")).status).toBe(200);
    expect(h.server.store.readLog("session", "scratch")).toBeNull();
    const rows = (await audit("ana", "?session=scratch")).rows;
    expect(rows.find((r) => r.kind === "delete")).toMatchObject({
      askedBy: [{ id: "ana", name: "Ana" }],
      note: "Deleted by an admin on 2026-12-31",
    });
    expect(rows.find((r) => r.kind === "turn")?.deleted).toMatchObject({
      reason: "admin",
      by: "ana",
    });
    // The id is free again: a session opened under it starts empty.
    const again = await h.join("cy", "Cy", P, "scratch", "Scratch two");
    expect(again.events().filter((e) => e.kind === "agent.turn.started")).toHaveLength(0);
  });
});
