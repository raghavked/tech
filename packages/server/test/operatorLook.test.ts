/**
 * An idle server on a database takes in what an operator's command left beside it (a key
 * rotation, an admin grant) without waiting for a request: a slow timer reads the documents
 * written since its last look, as the folder store's timer always did (server.ts
 * `lookForOperator`). Two processes on one pg-mem database.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { newDb } from "pg-mem";
import { afterEach, describe, expect, it } from "vitest";
import { queueAdminGrant } from "../src/adminGrants.js";
import { OrgRegistry } from "../src/orgs.js";
import { lastRotation, queueRotation } from "../src/sealing.js";
import { HenosisServer } from "../src/server.js";
import { MirrorStore, type PgPool, PostgresStore } from "../src/store/index.js";

const OLD = "the-old-sealing-secret-0001";
const NEW = "the-new-sealing-secret-0002";
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function memPool(db: ReturnType<typeof newDb>): PgPool {
  const { Pool } = db.adapters.createPg();
  return new Pool() as unknown as PgPool;
}

describe("an idle server on a database", () => {
  const roots: string[] = [];
  const closing: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  const start = async (lookMs: number | undefined) => {
    const db = newDb();
    const pg = new PostgresStore(memPool(db));
    await pg.ensureSchema();
    const root = mkdtempSync(join(tmpdir(), "henosis-operator-"));
    roots.push(root);
    const store = await MirrorStore.open(pg);
    const server = new HenosisServer({
      root,
      store,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      keysSecret: NEW,
      keysSecretPrevious: OLD,
      ...(lookMs === undefined ? {} : { operatorLookMs: lookMs }),
    });
    closing.push(() => server.close());
    await server.listen(0);
    server.orgs.createWorkspace({ userId: "ana", name: "Ana" }, "Acme");
    const { token } = server.orgs.createInvite("acme", "ana", { role: "member" });
    server.orgs.acceptInvite(token, { userId: "bo", name: "Bo", email: "bo@acme.test" });
    await store.flush();
    // The command's process: its own connection to the same database.
    const beside = await MirrorStore.open(new PostgresStore(memPool(db)));
    closing.push(() => beside.close());
    return { server, beside };
  };

  it("carries out a key rotation and an admin grant nobody made a request for", async () => {
    const { server, beside } = await start(40);
    const id = queueRotation(beside);
    const orgs = new OrgRegistry(beside);
    orgs.tenancy = "workspaces";
    expect(queueAdminGrant(beside, orgs, "acme", "bo")).toMatchObject({ already: false });
    await beside.flush();
    expect(server.orgs.isOrgAdmin("bo", "acme")).toBe(false);

    // No request is made. The timer's look reads what was written and takes it in.
    let done = false;
    for (let i = 0; i < 100 && !done; i++) {
      await pause(30);
      await beside.refreshDocs();
      done = lastRotation(beside)?.id === id && server.orgs.isOrgAdmin("bo", "acme");
    }
    expect(lastRotation(beside)?.id).toBe(id);
    expect(server.orgs.isOrgAdmin("bo", "acme")).toBe(true);
    expect(beside.readDoc("admin-grants")).toEqual({ grants: [] });
  });

  it("looks every few seconds unless told otherwise, and not at all once it is closed", async () => {
    const { server, beside } = await start(undefined);
    queueRotation(beside);
    await beside.flush();
    // Well inside the first interval nothing was looked at yet.
    await pause(150);
    await beside.refreshDocs();
    expect(lastRotation(beside)).toBeNull();
    await server.close();
    await pause(50);
    await beside.refreshDocs();
    expect(lastRotation(beside)).toBeNull();
  });
});
