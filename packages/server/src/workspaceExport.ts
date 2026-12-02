/**
 * The workspace export (docs/26_governance.md, "The archive"): everything a workspace created,
 * as one zip an admin downloads. It is written entry by entry as it is read, never assembled
 * in memory, and it is plain files: JSON, Markdown and CSV that read without Henosis.
 *
 *   README.txt                                  what this is and how it is laid out
 *   workspace.json                              the workspace, its teams and projects
 *   people.json                                 who is in it and their roles
 *   policy.json                                 its network policy, guard, follow-ups, spend limits, retention
 *   connectors.json                             its connectors, without their tokens
 *   projects/<project>/ledger.json              a project's ledger
 *   sessions/<project>/<session>/log.json       a session's log, every branch, as stored
 *   sessions/<project>/<session>/export.md      the same session as the readable export
 *   sessions/<project>/<session>/files/<branch>/<path>   the files of each branch as they stand
 *   sessions/withheld.json                      private sessions the exporter may not read
 *   chat/log.json                               groups, messages and councils
 *   memory/log.json                             team memory
 *   skills/bundle.json, skills/<name>/SKILL.md  the skills, as the bundle and as files
 *   skills/skills.json                          the skills with their history and uses
 *   benchmarks.json                             the benchmarks document, when the store has one
 *   audit/audit.csv, audit/audit.json           the audit trail
 *
 * Secrets are never in it: no model key, no connector token, no invitation token. What the
 * product keeps for particular people stays theirs: a private session the exporter is not on
 * the list of is named in `sessions/withheld.json` and not included, a group the exporter is
 * not in is left out of the chat log, and so are other people's private memory entries and
 * what a personal connector returned. A log that had something taken out says so in the README.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type ChatEvent, visibleEvents } from "@henosis/chat";
import type { SerializedLedger } from "@henosis/fleet";
import { Project } from "@henosis/fleet";
import { type SerializedLog, Session } from "@henosis/kernel";
import { isPrivateEntry } from "@henosis/memory";
import type { SessionEvent } from "@henosis/protocol";
import { auditCsv } from "./audit.js";
import { exportSessionMarkdown } from "./export.js";
import type { Governance } from "./governance.js";
import { POLICY_DOC } from "./network.js";
import { redactEvents } from "./privacy.js";
import type { HenosisServer } from "./server.js";
import { sessionDir } from "./storage.js";
import type { ZipWriter } from "./zip.js";

export const ARCHIVE_FORMAT = "henosis.workspace";
export const ARCHIVE_VERSION = 1;
/** A file of a session larger than this is named in the README and left out. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const pretty = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

export interface WorkspaceExportInput {
  server: HenosisServer;
  governance: Governance;
  root: string;
  orgId: string;
  /** The admin who asked: what is theirs to read is what is exported. */
  userId: string;
  userName: string;
  at: number;
}

export interface WorkspaceExportSummary {
  sessions: number;
  withheld: number;
  entries: number;
  bytes: number;
}

/** A store document's part that is one workspace's: `{orgs: {<org>: x}}` or `{<field>: {<org>: x}}`. */
export function ownPart(doc: unknown, orgId: string): unknown {
  if (!isRecord(doc)) return undefined;
  if (isRecord(doc.orgs)) return doc.orgs[orgId];
  const out: Record<string, unknown> = {};
  for (const [field, v] of Object.entries(doc)) {
    if (!isRecord(v) || v[orgId] === undefined) continue;
    out[field] = v[orgId];
  }
  return Object.keys(out).length ? out : undefined;
}

/** Write a workspace's archive into `zip` (the caller ends it) and say what went in. */
export async function writeWorkspaceArchive(
  zip: ZipWriter,
  input: WorkspaceExportInput,
): Promise<WorkspaceExportSummary> {
  const { server, governance, orgId, userId, root } = input;
  const when = new Date(input.at);
  const org = server.orgs.orgs.orgs.find((o) => o.id === orgId);
  if (!org) throw new Error("unknown workspace");
  const notes: string[] = [];
  const add = (name: string, content: string | Buffer) => zip.add(name, content, when);

  await add(
    "workspace.json",
    pretty({
      format: ARCHIVE_FORMAT,
      version: ARCHIVE_VERSION,
      exportedAt: when.toISOString(),
      exportedBy: { id: userId, name: input.userName },
      workspace: {
        id: org.id,
        name: org.name,
        teams: org.teams.map((t) => ({
          id: t.id,
          name: t.name,
          projects: t.projects.map((p) => ({ id: p.id, name: p.name })),
        })),
      },
    }),
  );

  const teamIds = new Set(org.teams.map((t) => t.id));
  const projectIds = org.teams.flatMap((t) => t.projects.map((p) => p.id));
  const inOrg = new Set(projectIds);
  await add(
    "people.json",
    pretty(
      server.orgs.members(orgId).map((m) => {
        const u = server.orgs.user(m.id);
        return {
          ...m,
          teams: (u?.teams ?? []).filter((t) => teamIds.has(t.teamId)),
          projects: (u?.projects ?? []).filter((p) => inOrg.has(p.projectId)),
        };
      }),
    ),
  );

  await add("policy.json", pretty(ownPart(server.store.readDoc(POLICY_DOC), orgId) ?? {}));
  await add(
    "connectors.json",
    pretty(server.connectors.list(orgId).map((c) => server.connectors.view(c, userId, true))),
  );

  // Projects: the ledger as the exporter may read it (a private session is not named in it).
  const see = (sessionId: string) => server.sight(userId, sessionId);
  for (const projectId of projectIds) {
    server.projects.get(projectId)?.flush();
    const ledger = server.store.readLog("ledger", projectId) as SerializedLedger | null;
    if (!ledger) continue;
    let out: unknown = ledger;
    if (server.privacy.anyIn(projectId)) {
      const state = Project.fromSerialized(ledger).state();
      const events: Record<string, unknown[]> = {};
      for (const [branch, list] of Object.entries(ledger.events))
        events[branch] = redactEvents(list, state, see);
      out = { ...ledger, events };
      notes.push(
        `projects/${projectId}/ledger.json: events of private sessions were taken out, so its chain does not verify.`,
      );
    }
    await add(`projects/${projectId}/ledger.json`, JSON.stringify(out));
  }

  // Sessions: the log as stored, the readable export, and each branch's files.
  const view = server.connectors.viewFor(orgId, userId);
  const withheld: { projectId: string; sessionId: string; ownerId: string | null }[] = [];
  let sessions = 0;
  for (const ref of governance.sessions(orgId)) {
    const { projectId, sessionId } = ref;
    if (!server.privacy.reads(userId, sessionId)) {
      withheld.push({
        projectId,
        sessionId,
        ownerId: server.privacy.record(sessionId)?.ownerId ?? null,
      });
      continue;
    }
    const host = server.projects.get(projectId)?.hosts.get(sessionId);
    const stored = host
      ? host.session.log.serialize()
      : (server.store.readLog("session", sessionId) as SerializedLog | null);
    if (!stored) continue;
    const base = `sessions/${projectId}/${sessionId}`;
    const events: SerializedLog["events"] = {};
    let changed = false;
    for (const [branch, list] of Object.entries(stored.events)) {
      const seen = view(list as SessionEvent[]);
      events[branch] = seen;
      if (seen !== list) changed = true;
    }
    if (changed)
      notes.push(
        `${base}/log.json: what a personal connector returned was taken out, so its chain does not verify; its files are not included.`,
      );
    await add(`${base}/log.json`, JSON.stringify(changed ? { ...stored, events } : stored));
    try {
      await add(
        `${base}/export.md`,
        exportSessionMarkdown(
          { root, store: server.store, projects: server.projects },
          sessionId,
          view,
        ),
      );
    } catch (err) {
      notes.push(
        `${base}/export.md: not written (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
    sessions++;
    if (changed) continue;
    const session = host?.session ?? Session.fromSerialized(stored);
    const dir = join(sessionDir(root, sessionId), "blobs");
    for (const branch of session.branches()) {
      for (const [path, hash] of Object.entries(session.state(branch).workspace)) {
        if (typeof hash !== "string") continue;
        let content: string | Buffer | undefined =
          host?.session.store.get(hash) ?? server.store.blobsOf?.(sessionId).get(hash);
        if (content === undefined && /^[0-9a-f]{64}$/.test(hash)) {
          const file = join(dir, hash);
          if (existsSync(file)) {
            if (statSync(file).size > MAX_FILE_BYTES) {
              notes.push(`${base}/files/${branch}/${path}: larger than 64 MB, not included.`);
              continue;
            }
            content = readFileSync(file);
          }
        }
        if (content !== undefined) await add(`${base}/files/${branch}/${path}`, content);
      }
    }
  }
  await add("sessions/withheld.json", pretty(withheld));

  // Groups, messages and councils: what the exporter may read of the workspace's chat log.
  const chat = server.chat(orgId).chat;
  const chatLog = chat.log.serialize();
  const chatState = chat.state();
  let chatCut = false;
  const chatEvents: Record<string, unknown[]> = {};
  for (const [branch, list] of Object.entries(chatLog.events)) {
    const seen = visibleEvents(chatState, list as ChatEvent[], userId);
    if (seen.length !== list.length) chatCut = true;
    chatEvents[branch] = seen;
  }
  if (chatCut)
    notes.push(
      "chat/log.json: groups the exporter is not a member of and private council instructions were taken out, so its chain does not verify.",
    );
  await add(
    "chat/log.json",
    JSON.stringify(chatCut ? { ...chatLog, events: chatEvents } : chatLog),
  );

  // Team memory: everything but other people's private entries.
  const memory = server.memory(orgId).ledger.serialize();
  let memoryCut = false;
  const memoryEvents: Record<string, unknown[]> = {};
  for (const [branch, list] of Object.entries(memory.events)) {
    memoryEvents[branch] = list.filter((e) => {
      const hidden =
        e.kind === "memory.appended" &&
        isPrivateEntry(e.payload.entry) &&
        e.payload.entry.attribution.userId !== userId;
      if (hidden) memoryCut = true;
      return !hidden;
    });
  }
  if (memoryCut)
    notes.push(
      "memory/log.json: other people's private entries were taken out, so its chain does not verify.",
    );
  await add(
    "memory/log.json",
    JSON.stringify(memoryCut ? { ...memory, events: memoryEvents } : memory),
  );

  // Skills: the open bundle, each skill as its own SKILL.md, and the full record.
  const bundle = server.skills.exportBundle(orgId, org.name, when.toISOString());
  await add("skills/bundle.json", pretty(bundle));
  for (const s of bundle.skills) await add(`skills/${s.file}`, s.markdown);
  await add("skills/skills.json", pretty(server.skills.list(orgId)));

  // Benchmarks, when the store has them: this workspace's part of the document.
  const benchmarks = server.store.readDoc("benchmarks");
  if (benchmarks !== null && benchmarks !== undefined) {
    const own = server.orgs.strict ? ownPart(benchmarks, orgId) : benchmarks;
    if (own !== undefined) await add("benchmarks.json", pretty(own));
    else
      notes.push(
        "benchmarks.json: the store's benchmarks document holds nothing of this workspace.",
      );
  }

  // The audit trail as the exporter reads it.
  const rows = governance.query(orgId, { userId, admin: true, leads: () => true });
  await add("audit/audit.csv", auditCsv(rows));
  await add("audit/audit.json", pretty(rows));

  const readme = [
    `Henosis workspace export: ${org.name} (${org.id})`,
    `Exported ${when.toISOString()} by ${input.userName} (${userId}).`,
    `Format ${ARCHIVE_FORMAT}, version ${ARCHIVE_VERSION}.`,
    "",
    "Layout",
    "  workspace.json                              the workspace, its teams and projects",
    "  people.json                                 who is in it and their roles",
    "  policy.json                                 network policy, guard, follow-ups, spend limits, retention",
    "  connectors.json                             connectors, without their tokens",
    "  projects/<project>/ledger.json              a project's ledger (hash-chained events)",
    "  sessions/<project>/<session>/log.json       a session's log, every branch, as stored",
    "  sessions/<project>/<session>/export.md      the same session, readable",
    "  sessions/<project>/<session>/files/<branch>/<path>   the files of each branch as they stand",
    "  sessions/withheld.json                      private sessions that are not in this archive",
    "  chat/log.json                               groups, messages and councils",
    "  memory/log.json                             team memory",
    "  skills/bundle.json, skills/<name>/SKILL.md  skills, as the bundle and as files",
    "  skills/skills.json                          skills with their history and uses",
    "  benchmarks.json                             benchmarks, when the workspace has them",
    "  audit/audit.csv, audit/audit.json           the audit trail",
    "",
    "A log is JSON: { version, branches: [{ name, parent, forkPoint, createdSeq }], events: { <branch>: [event] } }.",
    "An event is { id, prev, seq, branch, ts, actor, kind, payload }. `id` is the SHA-256 of the",
    "event without its id (canonical JSON), and `prev` is the id of the event before it on the",
    "branch, so a log that was not changed can be checked link by link. `ts` is a logical clock,",
    "not a time of day; the audit trail carries the times.",
    "",
    "Not in this archive: model keys, connector tokens and invitation tokens, which never leave",
    "the server; and what the product keeps for particular people (see the notes below).",
    "",
    withheld.length
      ? `${withheld.length} private ${withheld.length === 1 ? "session is" : "sessions are"} not included: the person who exported is not on ${withheld.length === 1 ? "its" : "their"} list. ${withheld.length === 1 ? "Its owner" : "Their owners"} can export ${withheld.length === 1 ? "it" : "them"} from the session.`
      : "No private session was left out.",
    ...(notes.length ? ["", "Notes", ...notes.map((n) => `  ${n}`)] : []),
    "",
  ].join("\n");
  await add("README.txt", readme);
  return { sessions, withheld: withheld.length, entries: zip.count, bytes: zip.bytes };
}
