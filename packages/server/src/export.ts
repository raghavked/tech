/**
 * Session export: the markdown report of a session, for GET /api/sessions/:id/export.md.
 * A live session is rendered from its host (so unflushed events are included); a session
 * only on disk is folded from its log. Pure apart from reading the log.
 */
import { KernelError, renderReport, type SerializedLog, Session } from "@henosis/kernel";
import type { SessionEvent } from "@henosis/protocol";
import type { ProjectHost } from "./projectHost.js";
import { FileStore, type LiveStore } from "./store/index.js";

export interface ExportSource {
  root: string;
  /** Where a session not hosted is read from; a `FileStore` on `root` when absent. */
  store?: LiveStore | undefined;
  projects: Map<string, ProjectHost>;
}

/** The session, live if hosted, otherwise from its persisted log; null when unknown. */
export function sessionForExport(src: ExportSource, sessionId: string): Session | null {
  for (const p of src.projects.values()) {
    const h = p.hosts.get(sessionId);
    if (h) return h.session;
  }
  let log: SerializedLog | null;
  try {
    log = (src.store ?? new FileStore(src.root)).readLog(
      "session",
      sessionId,
    ) as SerializedLog | null;
  } catch {
    return null; // a malformed id is simply not a session
  }
  return log ? Session.fromSerialized(log) : null;
}

/**
 * Render the export; throws a not_found KernelError when the session does not exist. `view`
 * is the log as the person asking may read it (connectors.ts): the report is then written
 * from that, so what a personal connector returned is in it only for the people who have it.
 */
export function exportSessionMarkdown(
  src: ExportSource,
  sessionId: string,
  view?: (events: SessionEvent[]) => SessionEvent[],
): string {
  const s = sessionForExport(src, sessionId);
  if (!s) throw new KernelError("not_found", `unknown session ${sessionId}`);
  if (!view) return renderReport(s);
  const data = s.log.serialize();
  const events: SerializedLog["events"] = {};
  let changed = false;
  for (const [branch, list] of Object.entries(data.events)) {
    const viewed = view(list);
    events[branch] = viewed;
    if (viewed !== list) changed = true;
  }
  return changed ? renderReport(Session.fromSerialized({ ...data, events })) : renderReport(s);
}

/** Path of the export endpoint; the web client links to the same string. */
export const EXPORT_PATH = /^\/api\/sessions\/([^/]+)\/export\.md$/;

/**
 * Headers for the response. A tab shows text/plain inline; `?download=1` asks for a file
 * named after the session, as text/markdown.
 */
export function exportHeaders(sessionId: string, download: boolean): Record<string, string> {
  const filename = `${sessionId}.md`;
  return {
    "content-type": download ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
    "content-disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`,
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  };
}
