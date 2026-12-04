#!/usr/bin/env node
/**
 * The measurement behind docs/17_performance.md, "Memory after an audit question": what the
 * server still holds once a page of the audit trail, one person's rows and an export's pages
 * were answered, after a collection (`--expose-gc`), so what is counted is what is kept and
 * not what is waiting to be freed.
 *
 *   node --expose-gc scripts/audit-heap.mjs --dir <store> [--repo .] [--org acme]
 *
 * The store is one made by `scripts/lists-at-size.mjs seed`; measure a copy. `--repo` names
 * the checkout whose built server is used, so two versions are measured on the same data.
 */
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
const dir = path.resolve(String(args.dir));
const org = String(args.org ?? "acme");
const { HenosisServer } = await import(
  pathToFileURL(path.join(repo, "packages/server/dist/index.js")).href
);
const { ScriptedModel, defaultTools } = await import(
  pathToFileURL(path.join(repo, "packages/runner/dist/index.js")).href
);

const heap = () => {
  globalThis.gc?.();
  globalThis.gc?.();
  return Math.round(process.memoryUsage().heapUsed / 1048576);
};
const server = new HenosisServer({
  root: dir,
  model: new ScriptedModel(),
  tools: defaultTools(),
  tenancy: "workspaces",
  keysSecret: "a-secret-for-the-measure-only",
});
const g = server.governance;
const reader = { userId: "ana", admin: true, leads: () => true };
const out = { repo, heapAtStartMB: heap(), steps: [] };
const step = (name, work) => {
  const t = performance.now();
  const n = work();
  out.steps.push({ name, ms: Math.round(performance.now() - t), rows: n, heapMB: heap() });
};
step("first page", () => g.queryPage(org, reader, {}, { limit: 50 }).total);
step("first page again", () => g.queryPage(org, reader, {}, { limit: 50 }).total);
step("one person", () => g.queryPage(org, reader, { person: "p0042" }, { limit: 50 }).total);
step("a later page", () => g.queryPage(org, reader, {}, { offset: 19000, limit: 50 }).rows.length);
step("export, a page at a time", () => {
  let sent = 0;
  let page = g.queryPage(org, reader, {}, { limit: 10000 });
  while (page.rows.length > 0) {
    sent += page.rows.length;
    page = g.queryPage(org, reader, {}, { limit: 10000, after: page.rows[page.rows.length - 1] });
  }
  return sent;
});
out.heapAtEndMB = heap();
console.log(JSON.stringify(out, null, 2));
await server.close();
process.exit(0);
