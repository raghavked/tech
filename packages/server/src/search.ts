/**
 * Search over everything the team keeps, for `GET /api/search`:
 *
 *   GET /api/search?q=<text>&org=<id>&kind=<session|message|memory|person|agent|file>&user=<id>
 *
 * Sessions (title, goal, intent), messages (what people said to the agent or the team in a
 * session, what the agent said back, and what was said in a group chat), team memory (key,
 * content, tags, author), people and agents (by name, with where they are right now), and
 * files (the workspace of every session, by path and by what a file says; workApi.ts). The
 * query takes three typed filters inline, `from:<person> in:<place> kind:<kind>`, the way
 * the search page's syntax hint teaches them. Counts are per kind and add up to `total`.
 *
 * Live project hosts are read in memory so unflushed events count; sessions only on disk are
 * folded from their logs, as the usage report does. The store keeps a logical clock, so a
 * session message carries its `seq`; a chat message carries the wall-clock `at` it was posted.
 *
 * Saved searches ("Keep this search") are persisted in <root>/searches.json per user; a new
 * message in a session or a group that matches one becomes a `search` notification for the
 * person who kept it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ChatState, type Group, isDeskAuthor, type Message } from "@henosis/chat";
import { Project, type ProjectState, type SerializedLedger } from "@henosis/fleet";
import { Session, type SessionState } from "@henosis/kernel";
import type { EntryRecord, MemoryState } from "@henosis/memory";
import type { SessionEvent } from "@henosis/protocol";
import { memoryFeed } from "./memoryQuery.js";
import type { OrgRegistry } from "./orgs.js";
import type { ProjectHost } from "./projectHost.js";
import { legacyDoc, listSessions, readLog, sessionDir } from "./storage.js";
import { FileStore, type LiveStore } from "./store/index.js";
import { fileQuery, matchFiles } from "./workApi.js";

export const SEARCH_PATH = "/api/search";
export const SAVED_SEARCH_PATH = /^\/api\/search\/saved(?:\/([^/]+))?$/;

export type SearchKind = "session" | "message" | "memory" | "person" | "agent" | "file";
export const SEARCH_KINDS: readonly SearchKind[] = [
  "session",
  "message",
  "memory",
  "person",
  "agent",
  "file",
];

export interface SearchQuery {
  /** The free text, with the inline filters already taken out. */
  text: string;
  org?: string;
  kind?: SearchKind;
  /** `from:bo`: who said or wrote it (a user id or name, or an agent's owner). */
  from?: string;
  /** `in:#billing` or `in:Billing page`: a group, a session or a project. */
  in?: string;
  /** Most hits per kind; `kind` set lifts it. */
  limit?: number;
}

export interface SearchHit {
  kind: SearchKind;
  id: string;
  orgId: string;
  /** The serif name: the session's title, the author, the person, the agent, the memory key. */
  title: string;
  /** Where it lives, in words: "in Billing page", "to the team in Invoice PDF", "#billing". */
  where: string;
  /** The matched text, cut around the first match. */
  snippet: string;
  /** The web client's hash route. */
  route: string;
  link: string;
  projectId?: string;
  sessionId?: string;
  groupId?: string;
  who?: string;
  whoKind?: "human" | "agent";
  status?: string | null;
  seq?: number;
  at?: number;
  /** Memory: the key, the kind of entry, whether a conflict names it, and who added it. */
  key?: string;
  entryKind?: string;
  conflict?: boolean;
  attribution?: string;
  /** People: their role word and the session they drive now; agents: the owner. */
  role?: string;
  driving?: string;
  ownerId?: string;
  score: number;
}

export interface SearchResult {
  q: string;
  query: SearchQuery;
  scope: { orgId: string; orgName: string } | null;
  counts: Record<SearchKind, number>;
  total: number;
  hits: SearchHit[];
  tookMs: number;
  /** Wall-clock time of the search, so a client can print ages for chat hits. */
  at: number;
}

export interface SavedSearch {
  id: string;
  userId: string;
  name: string;
  q: string;
  org?: string;
  at: number;
}

export interface SearchSource {
  root: string;
  projects: Map<string, ProjectHost>;
  orgs: Pick<OrgRegistry, "orgs" | "users" | "project" | "user">;
  chats: Map<string, { orgId: string; state(): ChatState }>;
  memory: (orgId: string) => { state(): MemoryState };
  /** Display names learned from sessions for people users.json does not know. */
  names: Map<string, string>;
  /**
   * Whether the person asking may read a group's messages (they are a member of it). Absent,
   * every group is read: a caller that searches for nobody in particular (the CLI, a test).
   */
  readsGroup?: ((group: Group) => boolean) | undefined;
  /**
   * A session's events as the person asking may read them (connectors.ts `viewEvents`): what a
   * personal connector returned is found only by the people who have it. Absent, the log as it is.
   */
  sessionEvents?: ((orgId: string, events: SessionEvent[]) => SessionEvent[]) | undefined;
  /**
   * Whether the person asking may read a session (privacy.ts): a private session is found by
   * its owner and the people it was shared with, by nobody else. Absent, every session is read.
   */
  readsSession?: ((sessionId: string) => boolean) | undefined;
  /** Whose private memory entries are found: the person asking. Absent, nobody's. */
  reader?: string | null | undefined;
  /** The sessions already loaded, for a caller that searches several times in a row (desk.ts). */
  sessions?: Map<string, Session> | undefined;
}

// ---- the query ----------------------------------------------------------------------------

const KIND_WORDS: Record<string, SearchKind> = {
  session: "session",
  sessions: "session",
  message: "message",
  messages: "message",
  memory: "memory",
  person: "person",
  people: "person",
  agent: "agent",
  agents: "agent",
  file: "file",
  files: "file",
};

/** `proration from:bo in:#billing kind:messages` → text and the three filters. */
export function parseQuery(raw: string): Pick<SearchQuery, "text" | "from" | "in" | "kind"> {
  const out: Pick<SearchQuery, "text" | "from" | "in" | "kind"> = { text: "" };
  const words: string[] = [];
  // A quoted value keeps its spaces: in:"Billing page".
  const re = /(\w+):("([^"]*)"|(\S+))|(\S+)/g;
  for (const m of raw.matchAll(re)) {
    const key = m[1]?.toLowerCase();
    const value = (m[3] ?? m[4] ?? "").trim();
    if (key === "from" && value) out.from = value;
    else if (key === "in" && value) out.in = value;
    else if (key === "kind" && value && KIND_WORDS[value.toLowerCase()])
      out.kind = KIND_WORDS[value.toLowerCase()] as SearchKind;
    else if (m[5]) words.push(m[5]);
    else if (m[0]) words.push(m[0]);
  }
  out.text = words.join(" ").trim();
  return out;
}

export function searchQueryOf(params: URLSearchParams): SearchQuery {
  const parsed = parseQuery(params.get("q") ?? "");
  const out: SearchQuery = { text: parsed.text };
  if (parsed.from) out.from = parsed.from;
  if (parsed.in) out.in = parsed.in;
  const kind = params.get("kind")?.trim().toLowerCase();
  const k = kind ? KIND_WORDS[kind] : parsed.kind;
  if (k) out.kind = k;
  const org = params.get("org")?.trim();
  if (org) out.org = org;
  const limit = Number(params.get("limit"));
  if (Number.isInteger(limit) && limit > 0) out.limit = limit;
  return out;
}

// ---- matching -----------------------------------------------------------------------------

/** 0 when `needle` is not in `hay`; higher for a match at the start or on a word boundary. */
export function scoreOf(needle: string, hay: string | null | undefined): number {
  if (!needle || !hay) return 0;
  const h = hay.toLowerCase();
  const at = h.indexOf(needle);
  if (at < 0) return 0;
  if (at === 0) return 3;
  return /[\s./:_#@-]/.test(h[at - 1] ?? "") ? 2 : 1;
}

/** The text cut to `width` around the first match, with ellipses where it was cut. */
export function snippetOf(needle: string, text: string, width = 160): string {
  const one = text.replace(/\s+/g, " ").trim();
  if (one.length <= width) return one;
  const at = needle ? one.toLowerCase().indexOf(needle) : -1;
  const start = at < 0 ? 0 : Math.max(0, Math.min(at - Math.floor(width / 3), one.length - width));
  const cut = one.slice(start, start + width);
  return `${start > 0 ? "…" : ""}${cut.trim()}${start + width < one.length ? "…" : ""}`;
}

function same(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b) && (a as string).toLowerCase() === (b as string).toLowerCase();
}

/** Does `from:` name this person or agent (by id, name, or the agent's owner)? */
function fromMatches(q: SearchQuery, ids: (string | undefined)[]): boolean {
  if (!q.from) return true;
  const want = q.from.replace(/^@/, "").toLowerCase();
  return ids.some((id) => id && id.toLowerCase() === want);
}

/** Does `in:` name this place (a session title, a project, a group)? */
function inMatches(q: SearchQuery, places: (string | undefined)[]): boolean {
  if (!q.in) return true;
  const want = q.in.replace(/^#/, "").toLowerCase();
  return places.some((p) => p && p.replace(/^#/, "").toLowerCase() === want);
}

// ---- sources ------------------------------------------------------------------------------

interface ProjectRow {
  orgId: string;
  orgName: string;
  teamId: string;
  projectId: string;
  name: string;
}

function projectRows(src: SearchSource, org?: string): ProjectRow[] {
  const out: ProjectRow[] = [];
  for (const o of src.orgs.orgs.orgs) {
    if (org && o.id !== org) continue;
    for (const t of o.teams)
      for (const p of t.projects)
        out.push({ orgId: o.id, orgName: o.name, teamId: t.id, projectId: p.id, name: p.name });
  }
  return out;
}

function ledgerOf(src: SearchSource, projectId: string): ProjectState | null {
  const live = src.projects.get(projectId);
  if (live) return live.state();
  const path = join(src.root, "projects", projectId, "ledger.json");
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as SerializedLedger;
    return Project.fromSerialized(data).state();
  } catch {
    return null;
  }
}

/** Every session with a log: live first, then the ones only on disk. */
export function loadSessions(src: SearchSource): Map<string, Session> {
  if (src.sessions) return src.sessions;
  const out = new Map<string, Session>();
  for (const host of src.projects.values())
    for (const [id, h] of host.hosts) out.set(id, h.session);
  const dir = join(src.root, "sessions");
  if (!existsSync(dir)) return out;
  for (const id of listSessions(src.root)) {
    if (out.has(id)) continue;
    try {
      const log = readLog(sessionDir(src.root, id));
      if (log) out.set(id, Session.fromSerialized(log));
    } catch {
      // a malformed id or log is simply not a session
    }
  }
  return out;
}

function nameOf(src: SearchSource, st: SessionState | null, userId: string): string {
  return (
    st?.participants[userId]?.actor.name ??
    src.orgs.user(userId)?.name ??
    src.names.get(userId) ??
    userId
  );
}

function agentNameOf(src: SearchSource, st: SessionState | null, ownerId: string | null): string {
  if (ownerId) return `${nameOf(src, st, ownerId)}'s agent`;
  const agent = st ? Object.values(st.participants).find((p) => p.actor.kind === "agent") : null;
  return agent?.actor.name ?? "The agent";
}

// ---- the search ---------------------------------------------------------------------------

export function search(src: SearchSource, q: SearchQuery, now = Date.now()): SearchResult {
  const t0 = performance.now();
  const needle = q.text.trim().toLowerCase();
  const counts: Record<SearchKind, number> = {
    session: 0,
    message: 0,
    memory: 0,
    person: 0,
    agent: 0,
    file: 0,
  };
  const scopeOrg = q.org ? src.orgs.orgs.orgs.find((o) => o.id === q.org) : undefined;
  const scope = scopeOrg ? { orgId: scopeOrg.id, orgName: scopeOrg.name } : null;
  const hits: SearchHit[] = [];
  if (!needle && !q.from && !q.in) return done();

  const projects = projectRows(src, q.org);
  const byProject = new Map(projects.map((p) => [p.projectId, p]));
  const ledgers = new Map<string, ProjectState | null>();
  for (const p of projects) ledgers.set(p.projectId, ledgerOf(src, p.projectId));
  const sessions = loadSessions(src);
  const want = (k: SearchKind) => !q.kind || q.kind === k;

  // People: everyone users.json knows in these orgs, plus the names sessions taught us.
  const people = new Map<string, { id: string; name: string; role: string; projects: string[] }>();
  const addPerson = (id: string, name: string, role: string, project?: string) => {
    const p = people.get(id) ?? { id, name, role, projects: [] };
    if (project && !p.projects.includes(project)) p.projects.push(project);
    if (role !== "member" && p.role === "member") p.role = role;
    people.set(id, p);
  };
  const orgIds = new Set(projects.map((p) => p.orgId));
  for (const u of src.orgs.users.values()) {
    const inOrg =
      u.orgs.some((o) => orgIds.has(o.orgId)) ||
      u.teams.some((t) => projects.some((p) => p.teamId === t.teamId)) ||
      u.projects.some((pp) => byProject.has(pp.projectId));
    if (!q.org || inOrg) addPerson(u.id, u.name, u.orgs[0]?.role ?? u.teams[0]?.role ?? "member");
  }
  for (const [id, name] of src.names) if (!people.has(id)) addPerson(id, name, "member");
  for (const [projectId, ledger] of ledgers)
    for (const m of Object.values(ledger?.members ?? {}))
      addPerson(m.userId, m.name, m.role, byProject.get(projectId)?.name ?? projectId);

  // Sessions and the messages inside them.
  const driving = new Map<string, string>(); // userId -> session title
  for (const [sessionId, session] of sessions) {
    const st = session.state();
    const row = byProject.get(st.projectId);
    if (!row) continue;
    // A private session is not found, and nothing of it is, by a person off its list.
    if (src.readsSession && !src.readsSession(sessionId)) continue;
    const ledgerRow = ledgers.get(st.projectId)?.sessions[sessionId];
    const title = st.title || ledgerRow?.title || sessionId;
    const ownerId = st.ownerId ?? ledgerRow?.ownerId ?? null;
    if (st.driver) driving.set(st.driver, title);
    for (const p of Object.values(st.participants))
      if (p.actor.kind === "human") addPerson(p.actor.id, p.actor.name, p.role, row.name);
    const link = `henosis://p/${row.projectId}/s/${sessionId}`;
    const route = `#/p/${row.projectId}/s/${sessionId}`;
    const goal = ledgerRow?.report?.goal ?? st.intent.goal?.text ?? "";
    const summary = ledgerRow?.report?.summary ?? "";
    const open = ledgerRow?.open ?? true;
    const status = st.status;

    if (want("session") && inMatches(q, [title, row.name]) && fromMatches(q, [ownerId ?? ""])) {
      const s = Math.max(
        scoreOf(needle, title) * 2,
        scoreOf(needle, sessionId),
        scoreOf(needle, goal),
        scoreOf(needle, summary),
      );
      if (s > 0 || (!needle && (q.from || q.in)))
        hits.push({
          kind: "session",
          id: `s:${sessionId}`,
          orgId: row.orgId,
          title,
          where: `in ${row.name}`,
          snippet: snippetOf(needle, goal || summary || ""),
          route,
          link,
          projectId: row.projectId,
          sessionId,
          status: open ? status : "closed",
          seq: st.seq,
          ...(ownerId ? { ownerId, who: nameOf(src, st, ownerId), whoKind: "human" } : {}),
          score: s + (open ? 0.5 : 0),
        });
    }

    if (want("agent") && inMatches(q, [title, row.name]) && fromMatches(q, [ownerId ?? ""])) {
      const agent = agentNameOf(src, st, ownerId);
      const s = Math.max(scoreOf(needle, agent), scoreOf(needle, "agent") > 0 ? 0.5 : 0);
      if (open && (s > 0 || (!needle && (q.from || q.in))))
        hits.push({
          kind: "agent",
          id: `a:${sessionId}`,
          orgId: row.orgId,
          title: agent,
          where: `in ${row.name}`,
          snippet: snippetOf(needle, title + (goal ? ` · ${goal}` : "")),
          route,
          link,
          projectId: row.projectId,
          sessionId,
          status,
          ...(ownerId ? { ownerId } : {}),
          score: s,
        });
    }

    // Files: the session's workspace, by path and by what a file says; each opens in its session.
    if (want("file") && inMatches(q, [title, row.name]) && (needle || q.from || q.in))
      for (const f of matchFiles(session, needle)) {
        if (!fromMatches(q, [f.by.id, f.by.name, f.by.kind === "agent" ? (ownerId ?? "") : ""]))
          continue;
        hits.push({
          kind: "file",
          id: `f:${sessionId}:${f.path}`,
          orgId: row.orgId,
          title: f.path,
          where: `in ${title}`,
          snippet: snippetOf(needle, f.line),
          route: `${route}${fileQuery(f.path)}`,
          link,
          projectId: row.projectId,
          sessionId,
          who: f.by.kind === "agent" ? agentNameOf(src, st, ownerId) : f.by.name,
          whoKind: f.by.kind === "agent" ? "agent" : "human",
          seq: f.seq,
          entryKind: f.kind,
          attribution: `last written by ${f.by.kind === "agent" ? agentNameOf(src, st, ownerId) : f.by.name} · turn ${f.turn}`,
          score: f.score,
        });
      }

    if (!want("message") || !inMatches(q, [title, row.name])) continue;
    const said = session.events(st.branch);
    for (const e of src.sessionEvents?.(row.orgId, said) ?? said) {
      const m = messageOf(src, st, e, ownerId);
      if (!m) continue;
      if (!fromMatches(q, [m.actorId, m.actorName, m.ownerId])) continue;
      const s = scoreOf(needle, m.text);
      if (s === 0 && needle) continue;
      hits.push({
        kind: "message",
        id: `m:${sessionId}:${e.id}`,
        orgId: row.orgId,
        title: m.actorName,
        where: m.toTeam ? `to the team in ${title}` : `in ${title}`,
        snippet: snippetOf(needle, m.text),
        route,
        link,
        projectId: row.projectId,
        sessionId,
        who: m.actorName,
        whoKind: m.kind,
        seq: e.seq,
        score: s,
      });
    }
  }

  // Group chats: what people and agents said in the organisation's groups.
  if (want("message"))
    for (const chat of src.chats.values()) {
      if (q.org && chat.orgId !== q.org) continue;
      if (!orgIds.has(chat.orgId) && q.org) continue;
      const st = chat.state();
      for (const [groupId, messages] of Object.entries(st.messages)) {
        const group = st.groups[groupId];
        if (!group) continue;
        if (src.readsGroup && !src.readsGroup(group)) continue;
        if (!inMatches(q, [`#${group.name}`, group.name])) continue;
        for (const msg of messages) {
          const who = chatAuthor(src, msg, sessions);
          if (!fromMatches(q, [who.id, who.name, who.ownerId])) continue;
          const s = scoreOf(needle, msg.text);
          if (s === 0 && needle) continue;
          hits.push({
            kind: "message",
            id: `c:${chat.orgId}:${msg.id}`,
            orgId: chat.orgId,
            title: who.name,
            where: `in #${group.name}`,
            snippet: snippetOf(needle, msg.text),
            route: `#/c/${chat.orgId}/${groupId}`,
            link: `henosis://c/${chat.orgId}/${groupId}`,
            groupId,
            who: who.name,
            whoKind: who.kind,
            at: msg.at,
            seq: msg.seq,
            score: s,
          });
        }
      }
    }

  // Team memory: live entries whose key, content, tags or author match.
  if (want("memory") && needle)
    for (const orgId of orgIds) {
      const st = src.memory(orgId).state();
      const feed = memoryFeed(st, { q: needle, status: ["active"] }, now, src.reader ?? null);
      const conflicted = new Set(
        feed.conflicts.filter((c) => !c.resolved).flatMap((c) => c.entryIds),
      );
      for (const e of feed.entries) {
        if (e.kind === "retraction") continue;
        const project = e.scope.projectId ? byProject.get(e.scope.projectId) : undefined;
        const author = memoryAuthor(e);
        if (!fromMatches(q, [e.attribution.userId, e.attribution.userName, author.name])) continue;
        if (!inMatches(q, [project?.name, e.scope.teamId, orgId])) continue;
        const s = Math.max(
          scoreOf(needle, e.key) * 2,
          scoreOf(needle, e.content),
          ...e.tags.map((t) => scoreOf(needle, t)),
        );
        hits.push({
          kind: "memory",
          id: `e:${e.id}`,
          orgId,
          title: e.key ?? e.kind,
          where: project
            ? `in ${project.name}`
            : e.scope.teamId
              ? `in team ${e.scope.teamId}`
              : "org-wide",
          snippet: snippetOf(needle, e.content),
          route: memoryRoute(e, orgId),
          link: project
            ? e.attribution.sessionId
              ? `henosis://p/${project.projectId}/s/${e.attribution.sessionId}`
              : `henosis://p/${project.projectId}`
            : "henosis://inbox",
          ...(project ? { projectId: project.projectId } : {}),
          ...(e.attribution.sessionId ? { sessionId: e.attribution.sessionId } : {}),
          ...(e.key ? { key: e.key } : {}),
          entryKind: e.kind,
          conflict: conflicted.has(e.id),
          attribution: attributionOf(e),
          who: author.name,
          whoKind: author.kind,
          seq: e.seq,
          score: s,
        });
      }
    }

  // People: by name or id; the sentence says where they are.
  if (want("person"))
    for (const p of people.values()) {
      if (!fromMatches(q, [p.id, p.name])) continue;
      if (q.in && !p.projects.some((pr) => inMatches(q, [pr]))) continue;
      const s = Math.max(scoreOf(needle, p.name) * 2, scoreOf(needle, p.id));
      if (s === 0 && needle) continue;
      const drives = driving.get(p.id);
      hits.push({
        kind: "person",
        id: `p:${p.id}`,
        orgId: scope?.orgId ?? projects[0]?.orgId ?? "default",
        title: p.name,
        where: p.projects.length ? `in ${p.projects.slice(0, 3).join(", ")}` : "",
        snippet: drives
          ? `driving ${drives}`
          : p.projects.length
            ? `${p.projects.length} project${p.projects.length === 1 ? "" : "s"}`
            : "",
        route: drives ? routeOfSession(sessions, drives) : "#/",
        link: "henosis://inbox",
        role: p.role,
        ...(drives ? { driving: drives } : {}),
        score: s,
      });
    }

  return done();

  function done(): SearchResult {
    for (const h of hits) counts[h.kind] += 1;
    const order: Record<SearchKind, number> = {
      session: 0,
      agent: 1,
      person: 2,
      message: 3,
      memory: 4,
      file: 5,
    };
    hits.sort(
      (a, b) =>
        order[a.kind] - order[b.kind] ||
        b.score - a.score ||
        (b.at ?? 0) - (a.at ?? 0) ||
        (b.seq ?? 0) - (a.seq ?? 0),
    );
    const cap = q.limit ?? (q.kind ? 200 : 40);
    const perKind: Record<SearchKind, number> = {
      session: 0,
      message: 0,
      memory: 0,
      person: 0,
      agent: 0,
      file: 0,
    };
    const kept = hits.filter((h) => {
      perKind[h.kind] += 1;
      return perKind[h.kind] <= cap;
    });
    const total = SEARCH_KINDS.reduce((n, k) => n + counts[k], 0);
    return {
      q: q.text,
      query: q,
      scope,
      counts,
      total,
      hits: kept,
      tookMs: Math.max(0, Math.round((performance.now() - t0) * 100) / 100),
      at: now,
    };
  }
}

/** A session event that is something somebody said, or null. */
function messageOf(
  src: SearchSource,
  st: SessionState,
  e: SessionEvent,
  ownerId: string | null,
): {
  text: string;
  actorId: string;
  actorName: string;
  ownerId: string | undefined;
  kind: "human" | "agent";
  toTeam: boolean;
} | null {
  if (e.kind === "directive.submitted")
    return {
      text: e.payload.input.text,
      actorId: e.actor,
      actorName: nameOf(src, st, e.actor),
      ownerId: undefined,
      kind: "human",
      toTeam: false,
    };
  if (e.kind === "note.posted")
    return {
      text: e.payload.text,
      actorId: e.actor,
      actorName: nameOf(src, st, e.actor),
      ownerId: undefined,
      kind: "human",
      toTeam: true,
    };
  if (e.kind === "agent.model.completed" && e.payload.text.trim())
    return {
      text: e.payload.text,
      actorId: e.actor,
      actorName: agentNameOf(src, st, ownerId),
      ownerId: ownerId ?? undefined,
      kind: "agent",
      toTeam: false,
    };
  return null;
}

function chatAuthor(
  src: SearchSource,
  msg: Message,
  sessions: Map<string, Session>,
): { id: string; name: string; kind: "human" | "agent"; ownerId: string | undefined } {
  if (msg.author.kind === "human")
    return {
      id: msg.author.userId,
      name: nameOf(src, null, msg.author.userId),
      kind: "human",
      ownerId: undefined,
    };
  // The desk (desk.ts) speaks in groups as the workspace's own agent, from no session.
  if (isDeskAuthor(msg.author))
    return { id: msg.author.sessionId, name: "The desk", kind: "agent", ownerId: undefined };
  const st = sessions.get(msg.author.sessionId)?.state() ?? null;
  const ownerId = st?.ownerId ?? null;
  return {
    id: msg.author.sessionId,
    name: agentNameOf(src, st, ownerId),
    kind: "agent",
    ownerId: ownerId ?? undefined,
  };
}

function routeOfSession(sessions: Map<string, Session>, title: string): string {
  for (const [id, s] of sessions) {
    const st = s.state();
    if ((st.title || id) === title) return `#/p/${st.projectId}/s/${id}`;
  }
  return "#/";
}

function memoryRoute(e: EntryRecord, orgId: string): string {
  const p = new URLSearchParams();
  if (e.scope.teamId) p.set("team", e.scope.teamId);
  if (e.scope.projectId) p.set("project", e.scope.projectId);
  const qs = p.toString();
  return `#/memory/${orgId}${qs ? `?${qs}` : ""}`;
}

/**
 * Who wrote a memory entry, as the memory browser names them: "Bo", "Bo's agent", "the
 * curator". An agent writes in its owner's name; the hit says the agent, so the person and
 * their agent stay two rows in "Said by".
 */
function memoryAuthor(e: EntryRecord): { name: string; kind: "human" | "agent" } {
  const a = e.attribution;
  const owner = a.userName ?? a.userId;
  if (a.agentId === "curator" || a.userId === "curator")
    return { name: "the curator", kind: "agent" };
  return a.agentId ? { name: `${owner}'s agent`, kind: "agent" } : { name: owner, kind: "human" };
}

function attributionOf(e: EntryRecord): string {
  const a = e.attribution;
  const parts = [`added by ${memoryAuthor(e).name}`];
  if (a.sessionId) parts.push(`session ${a.sessionId}`);
  if (a.commitSha) parts.push(`commit ${a.commitSha.slice(0, 7)}`);
  return parts.join(" · ");
}

// ---- saved searches -----------------------------------------------------------------------

/** The longest query (and name) a person may keep. */
export const MAX_SAVED_QUERY = 200;
/** How many searches one person may keep. */
export const MAX_SAVED_PER_PERSON = 20;

/** The store document saved searches are kept in (`searches.json` in a folder store). */
export const SAVED_SEARCHES_DOC = "searches";

/**
 * The searches people keep, as the store's `searches` document: the file
 * `<root>/searches.json` in a folder store, a row in a database, so they survive the machine.
 */
export class SavedSearches {
  private readonly store: LiveStore;
  private saved: SavedSearch[] = [];
  private counter = 0;
  /** Each kept query parsed once, when it is kept or loaded, not again for every message. */
  private readonly parsed = new Map<string, ReturnType<typeof parseQuery>>();

  /**
   * `legacyRoot`: a folder that may hold `searches.json` from before they were kept with the
   * store (a server on a database kept them on its own disk); read once when the store has none.
   */
  constructor(rootOrStore: string | LiveStore, legacyRoot?: string) {
    this.store = typeof rootOrStore === "string" ? new FileStore(rootOrStore) : rootOrStore;
    try {
      const data = (this.store.readDoc(SAVED_SEARCHES_DOC) ??
        legacyDoc(legacyRoot, SAVED_SEARCHES_DOC)) as { saved?: SavedSearch[] } | null;
      // A document written before the limits may hold more, or longer, than a person may keep.
      const kept = new Map<string, number>();
      this.saved = (data?.saved ?? []).filter((s) => {
        if (typeof s.q !== "string" || !s.q || s.q.length > MAX_SAVED_QUERY) return false;
        const n = (kept.get(s.userId) ?? 0) + 1;
        kept.set(s.userId, n);
        return n <= MAX_SAVED_PER_PERSON;
      });
    } catch {
      this.saved = [];
    }
  }

  list(userId: string): SavedSearch[] {
    return this.saved.filter((s) => s.userId === userId);
  }

  /** Keep a search; the same query kept twice by one person is one saved search. */
  save(userId: string, input: { name?: string; q: string; org?: string }): SavedSearch {
    const q = input.q.trim();
    if (!q) throw new Error("A saved search needs a query.");
    if (q.length > MAX_SAVED_QUERY)
      throw new Error(`A saved search is at most ${MAX_SAVED_QUERY} characters.`);
    const have = this.saved.find((s) => s.userId === userId && s.q === q && s.org === input.org);
    if (have) return have;
    if (this.list(userId).length >= MAX_SAVED_PER_PERSON)
      throw new Error(
        `You keep ${MAX_SAVED_PER_PERSON} searches. Remove one before you keep another.`,
      );
    this.counter += 1;
    const s: SavedSearch = {
      id: `ss${Date.now()}_${this.counter}`,
      userId,
      name: ((input.name ?? "").trim() || q).slice(0, MAX_SAVED_QUERY),
      q,
      ...(input.org ? { org: input.org } : {}),
      at: Date.now(),
    };
    this.saved.push(s);
    this.persist();
    return s;
  }

  remove(userId: string, id: string): boolean {
    const before = this.saved.length;
    this.saved = this.saved.filter((s) => !(s.userId === userId && s.id === id));
    if (this.saved.length === before) return false;
    this.parsed.delete(id);
    this.persist();
    return true;
  }

  /**
   * A person left an organisation: the searches they kept for it go, and with `all` (they are
   * in no organisation any more) the ones kept for none in particular go too.
   */
  forget(userId: string, orgId: string, all = false): void {
    const before = this.saved.length;
    this.saved = this.saved.filter(
      (s) => !(s.userId === userId && (s.org === orgId || (all && !s.org))),
    );
    if (this.saved.length !== before) this.persist();
  }

  /**
   * The saved searches a new text matches, for everyone but its author: the notification
   * path behind "Keep this search · tells you when something new matches". `hears` says
   * whether a keeper may read the place the text was said in; a search is never told of text
   * its keeper could not open.
   */
  matching(
    text: string,
    meta: { author: string; place: string; orgId: string },
    hears: (userId: string) => boolean = () => true,
  ): SavedSearch[] {
    const hay = text.toLowerCase();
    return this.saved.filter((s) => {
      if (s.userId === meta.author) return false;
      if (s.org && s.org !== meta.orgId) return false;
      const parsed = this.parsedOf(s);
      if (parsed.kind && parsed.kind !== "message") return false;
      if (parsed.text && !hay.includes(parsed.text.toLowerCase())) return false;
      if (parsed.from && !same(parsed.from.replace(/^@/, ""), meta.author)) return false;
      if (parsed.in && !same(parsed.in.replace(/^#/, ""), meta.place.replace(/^#/, "")))
        return false;
      if (!(parsed.text || parsed.from || parsed.in)) return false;
      return hears(s.userId);
    });
  }

  private parsedOf(s: SavedSearch): ReturnType<typeof parseQuery> {
    let p = this.parsed.get(s.id);
    if (!p) {
      p = parseQuery(s.q);
      this.parsed.set(s.id, p);
    }
    return p;
  }

  private persist(): void {
    this.store.writeDoc(SAVED_SEARCHES_DOC, { saved: this.saved });
  }
}
