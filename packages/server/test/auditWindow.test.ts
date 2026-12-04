/**
 * The recorded audit rows are not all in memory (auditRows.ts, governance.ts): a server reads
 * the documents a question needs, keeps a bounded few, picks a page out of the stream of rows
 * without holding the stream, and sends an export a page at a time.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedModel } from "@henosis/runner";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AuditRow, blankRow, compareRows, firstRows, sortRows } from "../src/audit.js";
import { AUDIT_ROWS_CHUNK, AUDIT_ROWS_WINDOW, RecordedRows } from "../src/auditRows.js";
import { AUDIT_WINDOW_MAX } from "../src/governance.js";
import { FileStore } from "../src/store/index.js";
import { type Harness, harness } from "./harness.js";

const T0 = 1_700_000_000_000;
const row = (i: number, more: Partial<AuditRow> = {}): AuditRow =>
  blankRow({
    id: `seed:${String(i).padStart(6, "0")}`,
    kind: "guard",
    orgId: "acme",
    at: T0 + i,
    ...more,
  });

describe("recorded rows, a document at a time", () => {
  it("keeps a bounded few documents in memory, however many rows are added and read", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-window-"));
    const store = new FileStore(root);
    const rows = new RecordedRows(store, (org) => org, 2);
    let most = 0;
    for (let i = 0; i < 2600; i += 130) {
      rows.append(
        "acme",
        Array.from({ length: 130 }, (_, k) => row(i + k)),
      );
      most = Math.max(most, rows.inMemory);
    }
    expect(rows.count("acme")).toBe(2600);
    // Six documents were written: five full, one of 100.
    const names = store.listDocs().filter((n) => n.startsWith("audit-rows."));
    expect(names).toHaveLength(6);
    expect((store.readDoc("audit-rows.acme.5") as { rows: AuditRow[] }).rows).toHaveLength(100);
    // Reading every row walks the documents and never holds more than two of them.
    let n = 0;
    for (const r of rows.each("acme")) {
      expect(r.id).toBe(row(n).id);
      n += 1;
      most = Math.max(most, rows.inMemory);
    }
    expect(n).toBe(2600);
    expect(most).toBeLessThanOrEqual(2);
    // One row is read by its place, and replaced in its document alone.
    expect(rows.at("acme", 1234)?.id).toBe(row(1234).id);
    rows.replace("acme", 1234, row(1234, { outcome: "answered" }));
    expect((store.readDoc("audit-rows.acme.2") as { rows: AuditRow[] }).rows[234]?.outcome).toBe(
      "answered",
    );
    expect(rows.at("acme", 2600)).toBeUndefined();

    // A process that starts on this store counts the rows from the names and one document.
    const again = new RecordedRows(store, (org) => org, 2);
    expect(again.reads).toBe(0);
    expect(again.count("acme")).toBe(2600);
    expect(again.reads).toBe(1);
    expect(again.count("nobody")).toBe(0);
    again.append("acme", [row(2600)]);
    expect(again.count("acme")).toBe(2601);
    expect(again.reads).toBe(1);
    rmSync(root, { recursive: true, force: true });
  });

  it("picks a page out of a stream in the trail's order, holding only the page", () => {
    // Rows in no order, some without a time, as the sources arrive.
    const all = Array.from({ length: 3000 }, (_, i) =>
      row((i * 7919) % 3000, i % 97 === 0 ? { at: null } : {}),
    );
    const sorted = sortRows([...all]);
    const first = firstRows(all, 50);
    expect(first.total).toBe(3000);
    expect(first.rows.map((r) => r.id)).toEqual(sorted.slice(0, 50).map((r) => r.id));
    // The rows after a given one: how an export asks for its next page.
    const after = sorted[1234] as AuditRow;
    const next = firstRows(all, 200, after);
    expect(next.rows.map((r) => r.id)).toEqual(sorted.slice(1235, 1435).map((r) => r.id));
    expect(next.total).toBe(3000 - 1235);
    expect(firstRows(all, 0).rows).toEqual([]);
    expect(compareRows(sorted[0] as AuditRow, sorted[1] as AuditRow)).toBeLessThan(0);
  });
});

describe("the trail of a workspace with many recorded rows", () => {
  let h: Harness;
  let seedRoot: string;
  const TOTAL = 12_340;
  const G = (rest = "") => `/api/governance/acme${rest}`;

  beforeAll(async () => {
    // A store that already holds the rows, as a long-lived server wrote them: 25 documents.
    seedRoot = mkdtempSync(join(tmpdir(), "henosis-trail-"));
    const store = new FileStore(seedRoot);
    for (let n = 0; n * AUDIT_ROWS_CHUNK < TOTAL; n++)
      store.writeDoc(`audit-rows.acme.${n}`, {
        orgId: "acme",
        rows: Array.from(
          { length: Math.min(AUDIT_ROWS_CHUNK, TOTAL - n * AUDIT_ROWS_CHUNK) },
          (_, i) => {
            const k = n * AUDIT_ROWS_CHUNK + i;
            return row(k, {
              askedBy: [{ id: k % 2 ? "bo" : "cy", name: k % 2 ? "Bo" : "Cy" }],
              note: `seeded ${k}`,
            });
          },
        ),
      });
    h = await harness(new ScriptedModel(), { store, root: seedRoot });
    await h.workspace("Acme", "ana", ["bo", "cy"]);
    await h.workspace("Beta", "zed");
  }, 60_000);
  afterAll(async () => {
    await h.close();
    rmSync(seedRoot, { recursive: true, force: true });
  });

  it("starts without reading the rows, and answers a page from the stream with a bounded few documents held", async () => {
    const g = h.server.governance;
    // Making the two workspaces recorded a few acts; the seeded documents were not read for it
    // beyond the last one, which the new rows were added to.
    expect(g.rowsHeld().reads).toBeLessThanOrEqual(2);
    expect(g.recorded("acme")).toBeGreaterThanOrEqual(TOTAL);
    const res = await h.call("GET", G("/audit?limit=50"), "ana");
    expect(res.status).toBe(200);
    const page = res.body as {
      rows: AuditRow[];
      total: number;
      next: number | null;
      facets: { people: { id: string }[]; projects: { id: string }[] };
    };
    expect(page.total).toBeGreaterThanOrEqual(TOTAL);
    expect(page.rows).toHaveLength(50);
    expect(page.next).toBe(50);
    // The same rows, in the same order, as the whole trail sorted would begin with.
    const whole = g.query("acme", { userId: "ana", admin: true, leads: () => true });
    expect(whole).toHaveLength(page.total);
    expect(page.rows.map((r) => r.id)).toEqual(whole.slice(0, 50).map((r) => r.id));
    const deep = (await h.call("GET", G("/audit?limit=50&offset=7000"), "ana")).body as typeof page;
    expect(deep.rows.map((r) => r.id)).toEqual(whole.slice(7000, 7050).map((r) => r.id));
    // The filters do not carry everyone who ever asked: the people of the page, and the
    // projects of the workspace.
    expect(page.facets.people.length).toBeLessThanOrEqual(50);
    expect(page.facets.projects.map((p) => p.id)).toEqual(["acme-main"]);
    const bo = (await h.call("GET", G("/audit?limit=5&person=bo"), "ana")).body as typeof page;
    expect(bo.total).toBeGreaterThanOrEqual(TOTAL / 2);
    expect(bo.rows.every((r) => r.askedBy.some((p) => p.id === "bo"))).toBe(true);
    expect(bo.facets.people.map((p) => p.id)).toContain("bo");
    // However much was read, no more than the window of documents is in memory.
    expect(g.rowsHeld().reads).toBeGreaterThan(25);
    expect(g.rowsHeld().documents).toBeLessThanOrEqual(AUDIT_ROWS_WINDOW);
  });

  it("refuses a page that begins too deep with a sentence, and says where to go", async () => {
    const res = await h.call("GET", G(`/audit?limit=50&offset=${AUDIT_WINDOW_MAX}`), "ana");
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe(
      "A page of the trail begins within its first 20,000 rows. Narrow the filter (a person, a project, dates), or export the trail.",
    );
  });

  it("sends an export a page at a time: every row once, in the trail's order", async () => {
    const g = h.server.governance;
    const whole = g.query("acme", { userId: "ana", admin: true, leads: () => true });
    const json = await fetch(`${h.base}${G("/audit.json")}?user=ana`);
    expect(json.status).toBe(200);
    const sent = ((await json.json()) as { rows: AuditRow[] }).rows;
    expect(sent).toHaveLength(whole.length);
    expect(sent.map((r) => r.id)).toEqual(whole.map((r) => r.id));
    expect(new Set(sent.map((r) => r.id)).size).toBe(whole.length);
    // The export itself is a row of the trail, written before it was sent, and not in it.
    const after = g.query("acme", { userId: "ana", admin: true, leads: () => true });
    expect(after[0]).toMatchObject({ kind: "admin", outcome: "trail exported" });
    expect(after[0]?.note).toBe(`Exported ${whole.length} rows of the audit trail as JSON`);
    const csv = await (await fetch(`${h.base}${G("/audit.csv")}?user=ana&person=cy`)).text();
    const lines = csv.trimEnd().split("\r\n");
    const cy = after.filter((r) => r.askedBy.some((p) => p.id === "cy")).length;
    expect(lines).toHaveLength(cy + 1);
    // One page of an export, by offset, with what the whole query held in its headers.
    const part = await fetch(
      `${h.base}${G("/audit.json")}?user=ana&limit=30&offset=5000&person=bo`,
    );
    const rows = ((await part.json()) as { rows: AuditRow[] }).rows;
    const allBo = sortRows(after.filter((r) => r.askedBy.some((p) => p.id === "bo")));
    expect(rows.map((r) => r.id)).toEqual(allBo.slice(5000, 5030).map((r) => r.id));
    expect(Number(part.headers.get("x-henosis-total"))).toBe(allBo.length);
    expect(part.headers.get("x-henosis-next")).toBe("5030");
    expect(g.rowsHeld().documents).toBeLessThanOrEqual(AUDIT_ROWS_WINDOW);
  }, 60_000);

  it("answers none of it to a person outside the workspace, or to nobody", async () => {
    for (const path of ["/audit?limit=5", "/audit.json?limit=5", "/audit.csv"]) {
      const outside = await h.call("GET", G(path), "zed");
      expect(outside.status, path).toBe(404);
      expect(outside.text).not.toContain("seeded");
      expect((await h.call("GET", G(path), null)).status, path).toBe(401);
      // A member who leads nothing reads no trail either.
      expect((await h.call("GET", G(path), "bo")).status, path).toBe(403);
    }
  });
});
