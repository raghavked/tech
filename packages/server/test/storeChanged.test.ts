/**
 * A second process on Postgres finds the documents another one changed by asking for those
 * written since its last look, not for the version of every document (store/mirror.ts
 * `refreshDocs`, store/postgresStore.ts `docsSince`). On pg-mem, counting the rows each look
 * reads from the documents table.
 */
import { newDb } from "pg-mem";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_VERSIONS_EVERY_MS,
  MirrorStore,
  type PgPool,
  PostgresStore,
} from "../src/store/index.js";

/** A pool on the database that counts the rows its plain reads of `docs` answer. */
function countedPool(db: ReturnType<typeof newDb>): { pool: PgPool; read: { rows: number } } {
  const { Pool } = db.adapters.createPg();
  const pool = new Pool() as unknown as PgPool;
  const read = { rows: 0 };
  const query = pool.query.bind(pool);
  pool.query = (async (sql: string, params?: unknown[]) => {
    const r = await query(sql, params);
    if (/^\s*select\b[\s\S]*\bfrom docs\b/i.test(sql)) read.rows += r.rows.length;
    return r;
  }) as PgPool["query"];
  return { pool, read };
}

describe("what a second process reads to find the documents that changed", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads the documents written since its last look, however many there are in all", async () => {
    const db = newDb();
    const a = countedPool(db);
    const pgA = new PostgresStore(a.pool);
    await pgA.ensureSchema();
    const one = await MirrorStore.open(pgA);
    for (let i = 0; i < 300; i++) one.writeDoc(`doc-${i}`, { n: i });
    await one.flush();

    const b = countedPool(db);
    const two = await MirrorStore.open(new PostgresStore(b.pool));
    expect(two.listDocs()).toHaveLength(300);

    // Nothing changed: a look reads no document row at all.
    b.read.rows = 0;
    expect(await two.refreshDocs()).toEqual([]);
    expect(b.read.rows).toBe(0);

    // Two of the three hundred change in the other process.
    one.writeDoc("doc-7", { n: "seven" });
    one.writeDoc("doc-250", { n: "two hundred and fifty" });
    one.writeDoc("doc-new", { n: "new" });
    await one.flush();
    b.read.rows = 0;
    expect((await two.refreshDocs()).sort()).toEqual(["doc-250", "doc-7", "doc-new"]);
    expect(two.readDoc("doc-7")).toEqual({ n: "seven" });
    expect(two.readDoc("doc-new")).toEqual({ n: "new" });
    // Three rows say which changed, and each of the three is read once.
    expect(b.read.rows).toBe(6);

    // A document this process wrote itself is asked about once and not read back.
    two.writeDoc("doc-9", { n: "nine" });
    await two.flush();
    b.read.rows = 0;
    expect(await two.refreshDocs()).toEqual([]);
    expect(b.read.rows).toBe(1);
    b.read.rows = 0;
    expect(await two.refreshDocs()).toEqual([]);
    expect(b.read.rows).toBe(0);

    // The first process sees that one the same way: once it has looked at its own writes,
    // a change elsewhere is one row that says so and one read of the document.
    one.writeDoc("doc-10", { n: "ten" });
    await one.flush();
    expect(await one.refreshDocs()).toEqual(["doc-9"]);
    two.writeDoc("doc-11", { n: "eleven" });
    await two.flush();
    a.read.rows = 0;
    expect(await one.refreshDocs()).toEqual(["doc-11"]);
    expect(a.read.rows).toBe(2);
    await one.close();
    await two.close();
  });

  it("still asks for every version once in a while, for a write that carried no number", async () => {
    const db = newDb();
    const a = countedPool(db);
    const pgA = new PostgresStore(a.pool);
    await pgA.ensureSchema();
    const one = await MirrorStore.open(pgA);
    for (let i = 0; i < 40; i++) one.writeDoc(`doc-${i}`, { n: i });
    await one.flush();
    const b = countedPool(db);
    const two = await MirrorStore.open(new PostgresStore(b.pool));

    // A server built before the numbers writes a document the old way.
    await a.pool.query("update docs set json = $2::jsonb, version = version + 1 where name = $1", [
      "doc-3",
      JSON.stringify({ n: "three" }),
    ]);
    expect(await two.refreshDocs()).toEqual([]);

    const real = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(real + ALL_VERSIONS_EVERY_MS + 1000);
    b.read.rows = 0;
    expect(await two.refreshDocs()).toEqual(["doc-3"]);
    expect(two.readDoc("doc-3")).toEqual({ n: "three" });
    // Every version, and the one document that moved.
    expect(b.read.rows).toBe(41);
    // The looks after it ask for what changed again.
    b.read.rows = 0;
    expect(await two.refreshDocs()).toEqual([]);
    expect(b.read.rows).toBe(0);
    await one.close();
    await two.close();
  });

  it("numbers the writes of a database made before the numbers", async () => {
    const db = newDb();
    const { pool } = countedPool(db);
    const pg = new PostgresStore(pool);
    await pg.ensureSchema();
    // A document as an older server left it: a version, and no number. And no counter row,
    // as on a database whose schema another build brought up half way.
    await pool.query("insert into docs (name, json, version) values ('orgs', '{}'::jsonb, 4)");
    await pool.query("delete from docs_head");
    expect(await pg.docsHead()).toBe(0);
    expect(await pg.writeDoc("orgs", { orgs: [] })).toBe(5);
    expect(await pg.writeDoc("users", { users: [] })).toBe(1);
    expect(await pg.docsHead()).toBe(2);
    expect(await pg.docsSince(0)).toEqual({
      rows: [
        { name: "orgs", version: 5 },
        { name: "users", version: 1 },
      ],
      head: 2,
    });
    expect(await pg.docsSince(1)).toEqual({ rows: [{ name: "users", version: 1 }], head: 2 });
    await pg.close();
  });
});
