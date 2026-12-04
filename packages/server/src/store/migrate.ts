/**
 * Migration between stores (`henosis migrate`). Every log and document is copied, then both
 * sides are folded and compared: a log's head hash is the id of the last event on each branch
 * (each id commits to the whole chain before it), a document's is its canonical hash. A copy
 * that does not fold to the same heads is reported and the migration refuses to finish.
 *
 * The contents of the files sessions wrote are copied too, a page at a time: from a folder's
 * `sessions/<id>/blobs` into the database's `blobs` table, or back. A version is named by the
 * hash of its content, so each one is checked as it is read and counted on both sides.
 */
import { createHash } from "node:crypto";
import { type ChainEvent, ChainLog, hashValue } from "@henosis/kernel";
import { type AnyLog, LOG_KINDS, type LogKind, type Store } from "./types.js";

/** File versions copied in one read. */
const BLOB_PAGE = 200;

export interface MigrateRow {
  /** `files`: the versions of the files one session wrote, counted in `events`. */
  kind: LogKind | "doc" | "files";
  id: string;
  branches: number;
  events: number;
  /** Head hash on each side, shortened; "-" when the side has nothing. */
  from: string;
  to: string;
  ok: boolean;
  /** Why a row is not ok. */
  reason?: string;
}

export interface MigrateReport {
  ok: boolean;
  rows: MigrateRow[];
}

/** Any serialized chain, loaded for its heads and its chain check. */
class AnyChainLog extends ChainLog<{ kind: string; payload: unknown }, ChainEvent> {
  static from(data: AnyLog): AnyChainLog {
    return new AnyChainLog().load(data);
  }
}

/** The head of every branch, folded into one hash; a broken chain yields null. */
export function headHash(log: AnyLog): { hash: string; events: number } | null {
  const chain = AnyChainLog.from(log);
  if (!chain.verify().ok) return null;
  const heads = chain.branchNames().map((b) => [b, chain.head(b)?.id ?? null]);
  const events = log.branches.reduce((n, b) => n + (log.events[b.name] ?? []).length, 0);
  return { hash: hashValue(heads), events };
}

/** Copy every log and document from one store to the other and verify each. */
export async function migrateStore(from: Store, to: Store): Promise<MigrateReport> {
  const rows: MigrateRow[] = [];
  for (const kind of LOG_KINDS) {
    for (const id of await from.listLogs(kind)) {
      const source = await from.readLog(kind, id);
      if (!source) continue;
      await to.writeLog(kind, id, source);
      const copy = await to.readLog(kind, id);
      const a = headHash(source);
      const b = copy ? headHash(copy) : null;
      const row: MigrateRow = {
        kind,
        id,
        branches: source.branches.length,
        events: a?.events ?? 0,
        from: a ? a.hash.slice(0, 12) : "broken",
        to: b ? b.hash.slice(0, 12) : copy ? "broken" : "-",
        ok: !!a && !!b && a.hash === b.hash && a.events === b.events,
      };
      if (!row.ok)
        row.reason = !a
          ? "source chain broken"
          : !copy
            ? "copy missing"
            : !b
              ? "copy chain broken"
              : "head hash differs";
      rows.push(row);
    }
  }
  for (const name of await from.listDocs()) {
    const json = await from.readDoc(name);
    await to.writeDoc(name, json);
    const back = await to.readDoc(name);
    const a = hashValue(json);
    const b = hashValue(back);
    rows.push({
      kind: "doc",
      id: name,
      branches: 0,
      events: 0,
      from: a.slice(0, 12),
      to: b.slice(0, 12),
      ok: a === b,
      ...(a === b ? {} : { reason: "document differs" }),
    });
  }
  rows.push(...(await migrateBlobs(from, to)));
  return { ok: rows.every((r) => r.ok), rows };
}

/** Every file version a store holds, by session: its hashes, read a page at a time. */
async function blobIndex(
  store: Store,
  each?: (scope: string, hash: string, content: string) => Promise<void>,
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!store.readBlobs) return out;
  let after: { scope: string; hash: string } | null = null;
  for (;;) {
    const page = await store.readBlobs(after, BLOB_PAGE);
    for (const b of page) {
      const own = out.get(b.scope) ?? new Set<string>();
      own.add(b.hash);
      out.set(b.scope, own);
      await each?.(b.scope, b.hash, b.content);
    }
    const last = page[page.length - 1];
    if (!last || page.length < BLOB_PAGE) return out;
    after = { scope: last.scope, hash: last.hash };
  }
}

/**
 * Copy the file versions, one row of the report per session that has any. A version whose
 * content does not hash to its name is not copied and fails its session's row; so does one
 * the target does not hold afterwards.
 */
async function migrateBlobs(from: Store, to: Store): Promise<MigrateRow[]> {
  if (!from.readBlobs || !to.putBlob) return [];
  const put = to.putBlob.bind(to);
  const damaged = new Map<string, number>();
  const source = await blobIndex(from, async (scope, hash, content) => {
    if (createHash("sha256").update(content).digest("hex") !== hash) {
      damaged.set(scope, (damaged.get(scope) ?? 0) + 1);
      return;
    }
    await put(scope, hash, content);
  });
  const target = await blobIndex(to);
  return [...source].map(([scope, hashes]): MigrateRow => {
    const held = target.get(scope) ?? new Set<string>();
    const copied = [...hashes].filter((h) => held.has(h)).length;
    const bad = damaged.get(scope) ?? 0;
    const ok = bad === 0 && copied === hashes.size;
    return {
      kind: "files",
      id: scope,
      branches: 0,
      events: hashes.size,
      from: String(hashes.size),
      to: String(copied),
      ok,
      ...(ok
        ? {}
        : {
            reason: bad
              ? `${bad} file version${bad === 1 ? "" : "s"} did not match the hash in the name`
              : "file versions missing in the copy",
          }),
    };
  });
}

/** The report as a plain-text table. */
export function renderMigrateTable(report: MigrateReport): string {
  const head = ["kind", "id", "branches", "events", "from", "to", "ok"];
  const body = report.rows.map((r) => [
    r.kind,
    r.id,
    r.kind === "doc" || r.kind === "files" ? "" : String(r.branches),
    r.kind === "doc" ? "" : String(r.events),
    r.from,
    r.to,
    r.ok ? "ok" : `MISMATCH (${r.reason ?? "differs"})`,
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]?.length ?? 0)));
  const line = (cells: string[]) =>
    cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
  const lines = [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)];
  const bad = report.rows.filter((r) => !r.ok).length;
  const files = report.rows.filter((r) => r.kind === "files");
  const versions = files.reduce((n, r) => n + r.events, 0);
  lines.push(
    bad
      ? `${bad} of ${report.rows.length} did not verify; the migration is not complete.`
      : `${report.rows.length - files.length} verified; every head hash matches.${
          files.length
            ? ` ${versions} file version${versions === 1 ? "" : "s"} of ${files.length} session${files.length === 1 ? "" : "s"} copied.`
            : ""
        }`,
  );
  return `${lines.join("\n")}\n`;
}
