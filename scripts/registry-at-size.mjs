#!/usr/bin/env node
/**
 * The measurements behind docs/17_performance.md, "The registry at the size of a service":
 * what a member joining and a team changing cost on a server of many workspaces, on the
 * Postgres store (pg-mem, so no database is needed).
 *
 *   node scripts/registry-at-size.mjs [--repo .] [--workspaces 200] [--people 20000] [--json out.json]
 *
 * `--repo` names the checkout whose built packages are used (`pnpm build` there first), so two
 * versions of the server are measured on the same data. The data is written in the shape
 * every version reads (one `orgs`, one `users` and one `invites` document); a version that
 * keeps a document per workspace moves it on its first start, and that is timed too.
 *
 * Two processes are played by two mirrors of the one database. The first makes each change;
 * what it wrote is counted where the writes reach the database. The second then reads what
 * changed (documents and bytes are counted where the reads leave the database) and brings
 * its registry up to date.
 */
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const rest = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith("--")) continue;
  const next = rest[i + 1];
  if (next !== undefined && !next.startsWith("--")) args[rest[i++].slice(2)] = next;
  else args[rest[i].slice(2)] = true;
}
const repo = path.resolve(String(args.repo ?? "."));
const WORKSPACES = Number(args.workspaces ?? 200);
const PEOPLE = Number(args.people ?? 20000);
const RUNS = Number(args.runs ?? 5);
const pad = (n, w = 5) => String(n).padStart(w, "0");
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const ms = (n) => Math.round(n * 10) / 10;

const serverDist = path.join(repo, "packages/server/dist/index.js");
const { OrgRegistry, MirrorStore, PostgresStore } = await import(pathToFileURL(serverDist).href);
const require = createRequire(path.join(repo, "packages/server/package.json"));
const { newDb } = require("pg-mem");

/** The documents as a server of workspaces held them before a document per workspace. */
function seedDocs() {
  const orgs = [];
  const users = [];
  const invites = [];
  const at = "2026-01-05T09:00:00.000Z";
  for (let w = 0; w < WORKSPACES; w++) {
    const id = `ws${pad(w, 3)}`;
    orgs.push({
      id,
      name: `Workspace ${pad(w, 3)}`,
      createdBy: `p${pad(w)}`,
      createdAt: at,
      teams: [0, 1, 2].map((t) => ({
        id: `${id}-team${t}`,
        name: `Team ${t}`,
        projects: [0, 1].map((p) => ({ id: `${id}-t${t}-proj${p}`, name: `Project ${t}.${p}` })),
      })),
    });
    for (let i = 0; i < 10; i++)
      invites.push({
        id: `${id}i${i}`,
        orgId: id,
        tokenHash: `${id}-${i}`.padEnd(64, "0"),
        role: "member",
        createdBy: `p${pad(w)}`,
        createdAt: at,
        expiresAt: "2999-01-01T00:00:00.000Z",
        uses: 0,
        revoked: false,
      });
  }
  for (let i = 0; i < PEOPLE; i++) {
    const w = i % WORKSPACES;
    const id = `ws${pad(w, 3)}`;
    users.push({
      id: `p${pad(i)}`,
      name: `Person ${pad(i)}`,
      email: `p${pad(i)}@${id}.test`,
      orgs: [{ orgId: id, role: i < WORKSPACES ? "admin" : "member" }],
      teams: [{ teamId: `${id}-team${i % 3}`, role: "member" }],
      projects: [],
    });
  }
  return { orgs: { orgs }, users: { users }, invites: { invites, removed: [] } };
}

/** The database with every document write and read counted. */
function counted(pg) {
  const tally = { written: 0, writtenBytes: 0, read: 0, readBytes: 0, names: [] };
  const size = (json) => JSON.stringify(json).length;
  const store = Object.create(pg);
  store.batch = async (ops) => {
    for (const o of ops)
      if (o.op === "writeDoc") {
        tally.written += 1;
        tally.writtenBytes += size(o.json);
        tally.names.push(o.name);
      }
    return pg.batch(ops);
  };
  store.writeDoc = async (name, json) => {
    tally.written += 1;
    tally.writtenBytes += size(json);
    tally.names.push(name);
    return pg.writeDoc(name, json);
  };
  store.readDocVersioned = async (name) => {
    const row = await pg.readDocVersioned(name);
    if (row) {
      tally.read += 1;
      tally.readBytes += size(row.json);
    }
    return row;
  };
  const reset = () =>
    Object.assign(tally, { written: 0, writtenBytes: 0, read: 0, readBytes: 0, names: [] });
  return { store, tally, reset };
}

const db = newDb();
const pool = () => new (db.adapters.createPg().Pool)();
const pg = new PostgresStore(pool());
await pg.ensureSchema();
const docs = seedDocs();
for (const [name, json] of Object.entries(docs)) await pg.writeDoc(name, json);
const seededBytes = Object.fromEntries(
  Object.entries(docs).map(([n, j]) => [n, JSON.stringify(j).length]),
);

// The first process: it starts on the documents as they are (and moves them if it does).
const a = counted(pg);
const t = performance.now();
const mirrorA = await MirrorStore.open(a.store);
const regA = new OrgRegistry(mirrorA);
regA.tenancy = "workspaces";
regA.limits = { ...regA.limits, teams: 1000, projects: 5000, invites: 100000 };
await mirrorA.flush();
const start = {
  ms: ms(performance.now() - t),
  documentsWritten: a.tally.written,
  bytesWritten: a.tally.writtenBytes,
};
a.reset();

// The second process, started after the first settled.
const b = counted(new PostgresStore(pool()));
const mirrorB = await MirrorStore.open(b.store);
const regB = new OrgRegistry(mirrorB);
regB.tenancy = "workspaces";
await mirrorB.flush();
b.reset();

async function measure(act, seen) {
  const rows = [];
  for (let run = 0; run < RUNS; run++) {
    a.reset();
    b.reset();
    const t0 = performance.now();
    const made = act(run);
    const t1 = performance.now();
    await mirrorA.flush();
    const t2 = performance.now();
    const written = { ...a.tally };
    const changed = await mirrorB.refreshDocs();
    const t3 = performance.now();
    if (changed.length > 0) regB.reload(changed);
    const t4 = performance.now();
    if (!seen(made, regB)) throw new Error("the second process did not see the change");
    rows.push({
      callMs: t1 - t0,
      storedMs: t2 - t1,
      documentsWritten: written.written,
      bytesWritten: written.writtenBytes,
      names: written.names,
      documentsReread: b.tally.read,
      bytesReread: b.tally.readBytes,
      rereadMs: t3 - t2,
      reloadMs: t4 - t3,
    });
  }
  const pick = (k) => median(rows.map((r) => r[k]));
  return {
    callMs: ms(pick("callMs")),
    storedMs: ms(pick("storedMs")),
    documentsWritten: pick("documentsWritten"),
    bytesWritten: pick("bytesWritten"),
    documentsWrittenNames: rows[0].names,
    documentsReread: pick("documentsReread"),
    bytesReread: pick("bytesReread"),
    rereadMs: ms(pick("rereadMs")),
    reloadMs: ms(pick("reloadMs")),
  };
}

const ORG = `ws${pad(Math.floor(WORKSPACES / 2), 3)}`;
const ADMIN = `p${pad(Math.floor(WORKSPACES / 2))}`;

// A member joins: an invitation was made earlier; accepting it is the join.
const tokens = [];
for (let i = 0; i < RUNS; i++) tokens.push(regA.createInvite(ORG, ADMIN, { role: "member" }).token);
await mirrorA.flush();
await mirrorB.refreshDocs().then((changed) => changed.length > 0 && regB.reload(changed));
const join = await measure(
  (run) => {
    const id = `new${run}`;
    regA.acceptInvite(tokens[run], { userId: id, name: `New ${run}`, email: `${id}@${ORG}.test` });
    return id;
  },
  (id, reg) => reg.isMember(id, ORG),
);

// A team changes: one is added to a workspace.
const teamAdded = await measure(
  (run) => regA.createTeam(ORG, `Platform ${run}`).id,
  (id, reg) => reg.orgOfTeam(id) === ORG,
);

// A team changes: a person of the workspace is made its lead.
const team = regA.createTeam(ORG, "Reliability").id;
await mirrorA.flush();
await mirrorB.refreshDocs().then((changed) => changed.length > 0 && regB.reload(changed));
const members = regA.members(ORG).filter((m) => m.role === "member");
const leadSet = await measure(
  (run) => {
    const who = members[run].id;
    regA.setTeamPlace(ORG, team, who, "lead");
    return who;
  },
  (who, reg) => reg.leadsTeam(who, team),
);

const out = {
  repo,
  workspaces: WORKSPACES,
  people: PEOPLE,
  runs: RUNS,
  seededBytes,
  documentsInStore: mirrorA.listDocs().length,
  start,
  join,
  teamAdded,
  leadSet,
};
console.log(JSON.stringify(out, null, 2));
if (args.json) await fs.writeFile(String(args.json), `${JSON.stringify(out, null, 2)}\n`);
await mirrorA.close();
await mirrorB.close();
