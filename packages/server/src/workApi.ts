/**
 * The work beside the agent (docs/23_work_panel.md): read-only HTTP routes for the Work panel
 * and the project page's Work section. Mounted from HenosisServer.route beside branchApi.
 *
 *   GET /api/projects/:project/sessions/:session/blobs?h=<hash>,<hash>  -> BlobsResponse
 *   GET /api/projects/:project/work                                      -> ProjectWork
 *
 * A session's client already holds the log, so it knows the hash of every file at every point
 * of every branch it is on; what it lacks is the content. `blobs` answers content by hash, and
 * only for hashes the session's own log names, so a hash learned elsewhere opens nothing.
 * Both routes sit under `/api/projects/:project`, which a server of workspaces answers only to
 * a person in the project's workspace (`orgOfRoute` in server.ts): to anyone else the project
 * does not exist.
 *
 * `work` lists what a project's sessions produced: every file of every session's main branch
 * with the session it lives in, who wrote it last and in which turn, and where the session was
 * left (`resumeFacts`), so an artifact always leads back to the session that made it.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  blobHashesOf,
  type ChangeAuthor,
  type FileKind,
  fileKind,
  KernelError,
  lastWrites,
  type ResumeFacts,
  resumeFacts,
  type Session,
  type SessionStatus,
  workHistory,
} from "@henosis/kernel";
import { MAIN_BRANCH } from "@henosis/protocol";
import type { ProjectHost } from "./projectHost.js";
import { sessionDir } from "./storage.js";

/** Content by hash. A hash the session does not name, or whose content this server no longer holds, is null. */
export interface BlobsResponse {
  blobs: Record<string, string | null>;
  /** Hashes asked for but left out of this answer because it was full; ask again for these. */
  more: string[];
}

export interface WorkFile {
  path: string;
  kind: FileKind;
  sessionId: string;
  /** The session's title. */
  title: string;
  hash: string;
  by: ChangeAuthor;
  turn: number;
  seq: number;
  /**
   * When this server first stored that content (ms since the epoch), or null when it cannot
   * say. The log keeps a logical clock; this is the blob file's own time on disk.
   */
  at: number | null;
}

export interface WorkSession {
  sessionId: string;
  title: string;
  ownerId: string | null;
  ownerName: string | null;
  status: SessionStatus;
  resume: ResumeFacts;
}

export interface ProjectWork {
  files: WorkFile[];
  sessions: WorkSession[];
  /** The server's clock when it answered, so a client prints ages against the same clock. */
  at: number;
}

export interface WorkApiSource {
  /** The store root: where a session's blobs live on disk. */
  root: string;
  project: (projectId: string) => ProjectHost;
  /** Whether the person asking may read a session (privacy.ts); absent, every session is listed. */
  reads?: ((sessionId: string) => boolean) | undefined;
}

/** The most hashes one request names, and the most content one answer carries. */
export const MAX_BLOBS_PER_REQUEST = 32;
export const MAX_BLOB_ANSWER_CHARS = 2_000_000;

const BLOBS = /^\/api\/projects\/([^/]+)\/sessions\/([^/]+)\/blobs$/;
const WORK = /^\/api\/projects\/([^/]+)\/work$/;

/** Every blob hash any branch of a session names. */
export function sessionHashes(session: Session): Set<string> {
  const out = new Set<string>();
  for (const branch of session.branches())
    for (const h of blobHashesOf(session.log.ownEvents(branch))) out.add(h);
  return out;
}

/** When a blob's content was first stored here, from the file's own time; null when it is not on disk. */
function storedAt(root: string, sessionId: string, hash: string): number | null {
  try {
    return Math.round(statSync(join(sessionDir(root, sessionId), "blobs", hash)).mtimeMs);
  } catch {
    return null;
  }
}

/** What a project's sessions produced, newest first. */
export function projectWork(src: WorkApiSource, projectId: string, now = Date.now()): ProjectWork {
  const host = src.project(projectId);
  const ledger = host.state();
  const files: WorkFile[] = [];
  const sessions: WorkSession[] = [];
  // Every session of the project, hosted or at rest: one at rest is read from the store.
  for (const sessionId of host.sessionIds()) {
    // What a private session wrote is listed for the people on its list only.
    if (src.reads && !src.reads(sessionId)) continue;
    const session = host.reader(sessionId);
    if (!session) continue;
    const st = session.state(MAIN_BRANCH);
    const title = st.title || ledger.sessions[sessionId]?.title || sessionId;
    const ownerId = st.ownerId ?? ledger.sessions[sessionId]?.ownerId ?? null;
    sessions.push({
      sessionId,
      title,
      ownerId,
      ownerName: ownerId
        ? (st.participants[ownerId]?.actor.name ?? ledger.members[ownerId]?.name ?? null)
        : null,
      status: st.status,
      resume: resumeFacts(st),
    });
    const paths = Object.keys(st.workspace);
    if (paths.length === 0) continue;
    const last = lastWrites(workHistory(session.events(MAIN_BRANCH)));
    for (const path of paths) {
      const hash = st.workspace[path] as string;
      const c = last.get(path);
      files.push({
        path,
        kind: fileKind(path),
        sessionId,
        title,
        hash,
        by: c?.by ?? { id: "system", name: "system", kind: "system" },
        turn: c?.turn ?? 0,
        seq: c?.seq ?? 0,
        at: storedAt(src.root, sessionId, hash),
      });
    }
  }
  files.sort(
    (a, b) =>
      (b.at ?? 0) - (a.at ?? 0) ||
      a.sessionId.localeCompare(b.sessionId) ||
      b.seq - a.seq ||
      a.path.localeCompare(b.path),
  );
  sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return { files, sessions, at: now };
}

/** Handle a work route; returns false when `url` is not one. */
export function handleWorkApi(
  url: URL,
  src: WorkApiSource,
  json: (code: number, body: unknown) => boolean,
): boolean {
  const work = url.pathname.match(WORK);
  if (work) return json(200, projectWork(src, decodeURIComponent(work[1] as string)));
  const m = url.pathname.match(BLOBS);
  if (!m) return false;
  const [, projectId, sessionId] = m as unknown as [string, string, string];
  // A session is read through its own project: the same id under another project is not found.
  const host = src.project(decodeURIComponent(projectId)).open(decodeURIComponent(sessionId));
  if (!host) throw new KernelError("not_found", `unknown session ${sessionId}`);
  const asked = [
    ...new Set(
      (url.searchParams.get("h") ?? "")
        .split(",")
        .map((h) => h.trim())
        .filter((h) => /^[0-9a-f]{64}$/.test(h)),
    ),
  ];
  const known = sessionHashes(host.session);
  const body: BlobsResponse = { blobs: {}, more: [] };
  let size = 0;
  for (const [i, hash] of asked.entries()) {
    if (i >= MAX_BLOBS_PER_REQUEST || size > MAX_BLOB_ANSWER_CHARS) {
      body.more.push(hash);
      continue;
    }
    const content = known.has(hash) ? (host.session.store.get(hash) ?? null) : null;
    body.blobs[hash] = content;
    size += content?.length ?? 0;
  }
  return json(200, body);
}

// ---- search: a file found by its path or by what it says ------------------------------------

export interface FileMatch {
  path: string;
  kind: FileKind;
  by: ChangeAuthor;
  turn: number;
  seq: number;
  /** The line that matched, or the first line of the file when the path did. */
  line: string;
  /** 1-based line number of `line`. */
  lineNo: number;
  /** Higher for a match in the path than in the content. */
  score: number;
}

/** The longest file read for a content match; a longer one is still found by its path. */
const MAX_SEARCHED_CHARS = 400_000;

/**
 * The files of a session's main branch whose path or content holds `needle` (lower case).
 * With an empty needle every file matches: a search by `from:` or `in:` alone lists them.
 */
export function matchFiles(session: Session, needle: string): FileMatch[] {
  const st = session.state(MAIN_BRANCH);
  const paths = Object.keys(st.workspace).sort();
  if (paths.length === 0) return [];
  const last = lastWrites(workHistory(session.events(MAIN_BRANCH)));
  const out: FileMatch[] = [];
  for (const path of paths) {
    const content = session.store.get(st.workspace[path] as string) ?? "";
    const lines = content.length <= MAX_SEARCHED_CHARS ? content.split("\n") : [];
    const inPath = needle ? path.toLowerCase().indexOf(needle) : 0;
    let lineNo = 0;
    if (needle && inPath < 0) {
      lineNo = lines.findIndex((l) => l.toLowerCase().includes(needle)) + 1;
      if (lineNo === 0) continue;
    }
    const firstSaid = lines.findIndex((l) => l.trim() !== "");
    const at = lineNo > 0 ? lineNo : firstSaid + 1 || 1;
    const c = last.get(path);
    out.push({
      path,
      kind: fileKind(path),
      by: c?.by ?? { id: "system", name: "system", kind: "system" },
      turn: c?.turn ?? 0,
      seq: c?.seq ?? 0,
      line: (lines[at - 1] ?? "").trim(),
      lineNo: at,
      // A name that starts the file's own name ranks first, then anywhere in the path, then the text.
      score:
        inPath < 0
          ? 1
          : path
                .slice(path.lastIndexOf("/") + 1)
                .toLowerCase()
                .startsWith(needle)
            ? 3
            : 2,
    });
  }
  return out;
}

/** `?file=<path>` on a session's route: the stable link to a file in its session. */
export function fileQuery(path: string): string {
  return `?file=${encodeURIComponent(path)}`;
}
