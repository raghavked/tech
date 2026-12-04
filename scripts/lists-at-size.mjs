#!/usr/bin/env node
/**
 * The measurements behind docs/17_performance.md, "Lists at the size of a company": one
 * workspace of 1,000 people, 200 projects in 10 teams and 10,000 finished sessions on a folder
 * store, and what the routes that used to answer whole lists cost on it.
 *
 *   node scripts/lists-at-size.mjs seed    --dir <store> [--repo .] [--people 1000] [--projects 200] [--sessions 10000] [--rows 20000]
 *   node scripts/lists-at-size.mjs measure --dir <store> [--repo .] [--port 7791] [--json out.json] [--only audit]
 *
 * `--repo` names the checkout whose built packages are used (`pnpm build` there first), so the
 * same store can be measured with two versions of the server. `seed` writes the store through
 * the server's own classes: every session is made by its owner and runs one turn of the
 * scripted model. `measure` starts `henosis serve` on the store as it is (measure a copy when
 * the store is to be measured again), and times each route cold (the first request after the
 * start) and warm (the median of five more), with the size of the answer and the server's
 * memory after it. The rows from "invitations" on are the lists paged in the second round (the
 * open invitations, the people of the spend limits, the convene sheet's models, the audit
 * filter's projects; the usage report's people under each provider are in "usage of the
 * workspace"). `--only audit` asks the audit trail alone (a first page, a later page, one
 * person's rows, the export), for the memory an audit question leaves behind by itself.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [cmd, ...rest] = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith("--")) continue;
  const next = rest[i + 1];
  if (next !== undefined && !next.startsWith("--")) args[rest[i++].slice(2)] = next;
  else args[rest[i].slice(2)] = true;
}
const repo = path.resolve(String(args.repo ?? "."));
const dir = path.resolve(String(args.dir ?? "./store-size"));
const ORG = "acme";
const ADMIN = "ana";
const pad = (n, w = 4) => String(n).padStart(w, "0");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function seed() {
  const people = Number(args.people ?? 1000);
  const projects = Number(args.projects ?? 200);
  const sessions = Number(args.sessions ?? 10000);
  const rows = Number(args.rows ?? 20000);
  const { HenosisServer, DEFAULT_LIMITS, blankRow, FileStore } = await import(
    pathToFileURL(path.join(repo, "packages/server/dist/index.js")).href
  );
  const { ScriptedModel, defaultTools } = await import(
    pathToFileURL(path.join(repo, "packages/runner/dist/index.js")).href
  );
  await fs.rm(dir, { recursive: true, force: true });
  const server = new HenosisServer({
    root: dir,
    model: new ScriptedModel(),
    tools: defaultTools(),
    tenancy: "workspaces",
    keysSecret: "a-secret-for-the-seed-only",
    // A session that came to rest is let go at the next look: the seed holds few at a time.
    sessionIdleMs: 0,
    limits: { ...DEFAULT_LIMITS, teams: 1000, projects: 5000, invites: 100000 },
  });
  const t0 = Date.now();
  const orgs = server.orgs;
  orgs.createWorkspace({ userId: ADMIN, name: "Ana" }, "Acme");
  const ids = [ADMIN];
  for (let i = 1; i < people; i++) {
    const id = `p${pad(i)}`;
    const { token } = orgs.createInvite(ORG, ADMIN, { role: "member" });
    orgs.acceptInvite(token, { userId: id, name: `Person ${pad(i)}`, email: `${id}@acme.test` });
    ids.push(id);
  }
  console.log(`people: ${ids.length} in ${Date.now() - t0} ms`);
  const teams = [];
  for (let t = 0; t < 10; t++) teams.push(orgs.createTeam(ORG, `Team ${pad(t + 1, 2)}`).id);
  const projectIds = [];
  for (let p = 0; p < projects; p++)
    projectIds.push(orgs.createProject(ORG, `Project ${pad(p + 1, 3)}`, teams[p % 10]).id);
  console.log(`teams: 10, projects: ${projectIds.length}`);
  const per = Math.ceil(sessions / projects);
  let made = 0;
  for (const [p, projectId] of projectIds.entries()) {
    for (let k = 0; k < per && made < sessions; k++) {
      const owner = ids[(p * 7 + k * 13) % ids.length];
      const sessionId = `${projectId}-s${pad(k + 1, 3)}`;
      const host = server.host(sessionId, `Work ${pad(made + 1, 5)}`, projectId, owner);
      host.session.join("main", { id: owner, kind: "human", name: `Person ${owner}` }, "owner");
      host.session.directive("main", owner, { text: `Build a helper number ${made + 1}` });
      await host.drive();
      made += 1;
    }
    // The project's sessions are at rest: their hosts and the project itself are let go.
    server.sweepHosts(true);
    if ((p + 1) % 20 === 0)
      console.log(
        `sessions: ${made} of ${sessions} after ${Math.round((Date.now() - t0) / 1000)} s`,
      );
  }
  await server.close();
  // Recorded audit rows, as a long-lived server wrote them: documents of 500.
  const store = new FileStore(dir);
  const held = [];
  for (const name of store.listDocs()) {
    if (!name.startsWith("audit-rows.")) continue;
    const doc = store.readDoc(name);
    if (doc && Array.isArray(doc.rows)) held.push(...doc.rows);
  }
  const base = Date.now() - rows * 60_000;
  const all = [
    ...Array.from({ length: rows }, (_, i) =>
      blankRow({
        id: `seed:${pad(i, 7)}`,
        kind: "admin",
        orgId: ORG,
        at: base + i * 60_000,
        askedBy: [{ id: ids[i % ids.length], name: `Person ${ids[i % ids.length]}` }],
        outcome: "seeded",
        note: `Seeded act ${i + 1}`,
      }),
    ),
    ...held,
  ];
  for (let n = 0; n * 500 < all.length; n++)
    store.writeDoc(`audit-rows.${ORG}.${n}`, {
      orgId: ORG,
      rows: all.slice(n * 500, n * 500 + 500),
    });
  await store.close?.();
  console.log(
    `seeded ${dir}: ${ids.length} people, ${projectIds.length} projects, ${made} sessions, ${all.length} recorded audit rows in ${Math.round((Date.now() - t0) / 1000)} s`,
  );
}

async function measure() {
  const port = Number(args.port ?? 7791);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [path.join(repo, "packages/cli/dist/main.js"), "serve", "--dir", dir, "--port", String(port)],
    {
      env: { ...process.env, HENOSIS_TENANCY: "workspaces", HENOSIS_OFFLINE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  child.stderr.on("data", (d) => {
    log += d;
  });
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() - started > 180_000) throw new Error(`the server did not start:\n${log}`);
    await sleep(100);
  }
  const startMs = Date.now() - started;
  const rss = async () => {
    const status = await fs.readFile(`/proc/${child.pid}/status`, "utf8");
    return Math.round(Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024);
  };
  const get = async (route, as = ADMIN) => {
    const t = performance.now();
    const res = await fetch(`${base}${route}${route.includes("?") ? "&" : "?"}user=${as}`);
    const body = await res.arrayBuffer();
    return { ms: performance.now() - t, bytes: body.byteLength, status: res.status, body };
  };
  const timed = async (name, route, more = {}) => {
    const cold = await get(route, more.as);
    const warm = [];
    for (let i = 0; i < 5; i++) warm.push((await get(route, more.as)).ms);
    warm.sort((a, b) => a - b);
    const row = {
      name,
      route,
      status: cold.status,
      coldMs: Math.round(cold.ms),
      warmMs: Math.round(warm[2]),
      kB: Math.round(cold.bytes / 102.4) / 10,
      rssMB: await rss(),
      ...more,
    };
    console.log(JSON.stringify(row));
    return { row, cold };
  };
  const out = { repo, dir, startMs, rssAtStartMB: await rss(), rows: [] };
  console.log(`started in ${startMs} ms, ${out.rssAtStartMB} MB`);
  const push = async (...a) => out.rows.push((await timed(...a)).row);

  const ws = JSON.parse(Buffer.from((await get("/api/workspaces")).body).toString());
  // The team with the most projects: the manager's page that costs the most.
  const team = [...ws.workspaces[0].teams].sort((a, b) => b.projects.length - a.projects.length)[0];
  const auditOnly = args.only === "audit";
  if (!auditOnly) {
    await push("members, first page (or all)", `/api/workspaces/${ORG}/members`);
    // An admin's answer also carries the open invitations (the seed left one per person).
    await push("members, read by a member", `/api/workspaces/${ORG}/members`, { as: "p0001" });
    await push("members, filtered", `/api/workspaces/${ORG}/members?q=person%200042&limit=10`, {
      as: "p0001",
    });
    await push("directory, first page (or all)", `/api/chat/${ORG}/directory`);
    await push("directory, filtered", `/api/chat/${ORG}/directory?q=work%2000042&limit=30`);
    {
      // The manager's page of one team: one request where the route exists, else what the page
      // did before (the latest page, the live sessions and the lean state of every project).
      const one = await get(`/api/teams/${team.id}/board`);
      if (one.status === 200) await push("team page, one request", `/api/teams/${team.id}/board`);
      else {
        const t = performance.now();
        let bytes = 0;
        let requests = 0;
        for (const p of team.projects)
          for (const route of [
            `/api/projects/${p.id}/sessions?limit=100&phase=live`,
            `/api/projects/${p.id}/sessions?limit=20`,
            `/api/projects/${p.id}?lean=1`,
          ]) {
            bytes += (await get(route)).bytes;
            requests += 1;
          }
        const row = {
          name: "team page, a request per list of each project",
          requests,
          coldMs: Math.round(performance.now() - t),
          kB: Math.round(bytes / 102.4) / 10,
          rssMB: await rss(),
        };
        console.log(JSON.stringify(row));
        out.rows.push(row);
      }
    }
    await push("usage of the workspace", `/api/usage?org=${ORG}`);
    await push("usage of one project", `/api/usage?project=${team.projects[0].id}`);
  }
  if (!auditOnly) {
    // The lists that were still answered whole after the first round of paging. A server
    // from before answers the same routes with everything (it does not read the page asked
    // for), so one run of this script on each build is the before and the after.
    await push(
      "invitations, a page of the open ones",
      `/api/workspaces/${ORG}/invites?state=open&limit=10`,
    );
    await push(
      "invitations, filtered",
      `/api/workspaces/${ORG}/invites?state=open&q=admin&limit=10`,
    );
    await push("spend limits, the card's first page", `/api/governance/${ORG}/spend?limit=10`);
    await push(
      "spend limits, people filtered",
      `/api/governance/${ORG}/spend?q=person%200042&limit=10`,
    );
    await push(
      "spend limits, read for the team and project cards",
      `/api/governance/${ORG}/spend?limit=1`,
    );
    await push(
      "convene sheet, models found by name",
      `/api/chat/${ORG}/directory?q=person%200042&limit=12`,
    );
    // The route is new: a server from before answers 404 and its trail's first page names every project.
    await push(
      "audit filter, projects found by name",
      `/api/governance/${ORG}/audit/projects?q=project%20042&limit=8`,
    );
  }
  await push("audit, first page", `/api/governance/${ORG}/audit?limit=50`);
  if (auditOnly)
    await push("audit, a later page", `/api/governance/${ORG}/audit?limit=50&offset=19000`);
  await push("audit, one person", `/api/governance/${ORG}/audit?limit=50&person=p0042`);
  await push("audit export, CSV", `/api/governance/${ORG}/audit.csv`);
  out.rssAtEndMB = await rss();
  console.log(`memory at the end: ${out.rssAtEndMB} MB`);
  child.kill("SIGTERM");
  if (args.json) await fs.writeFile(String(args.json), JSON.stringify(out, null, 2));
}

if (cmd === "seed") await seed();
else if (cmd === "measure") await measure();
else {
  console.error("usage: lists-at-size.mjs seed|measure --dir <store> [--repo <checkout>]");
  process.exit(2);
}
