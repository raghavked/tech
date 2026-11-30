/** A tiny hash router: `#/`, `#/p/:projectId`, `#/p/:projectId/s/:sessionId[?file=<path>]`, `#/m/:teamId`, `#/c/:orgId[/:groupId[/council/:councilId[/instruct/:profileId]]]`, `#/inbox`, `#/approvals`, `#/glance`, `#/memory/:orgId`, `#/settings`, `#/join/:token`, `#/auth/callback`. */
import { useSyncExternalStore } from "react";

export type Route =
  | { name: "home" }
  /** Identity (auth.ts): the provider sent the person back; `query` is its `code=&state=`. */
  | { name: "auth"; query: string }
  | { name: "fleet"; projectId: string }
  /**
   * A session. `file` opens that workspace file in the Work panel beside it (`?file=<path>`,
   * the stable link to a file in its session); `view` says how (`changes`, `source`,
   * `preview`); `resume` puts the recap line up and the cursor in the composer (`?resume=1`).
   */
  | {
      name: "session";
      projectId: string;
      sessionId: string;
      title: string | null;
      file: string | null;
      view: string | null;
      resume: boolean;
    }
  | { name: "management"; teamId: string }
  /**
   * Groups and chats: one group, or the org's list with the new-group sheet (`?new=1`). The
   * council (docs/19_council.md): `convene` opens the sheet on a group (`?convene=1`);
   * `councilId` is a council room inside the group; `instruct` is the one-to-one room with
   * that member model (by profile id).
   */
  | {
      name: "chat";
      orgId: string;
      groupId: string | null;
      newGroup: boolean;
      convene: boolean;
      councilId: string | null;
      instruct: string | null;
    }
  | { name: "inbox" }
  | { name: "approvals" }
  /** The glance (widgets): the menu-bar panel, a bare surface the desktop shell opens under its item. */
  | { name: "glance" }
  /** Search over everything the team keeps; `q` is the query, `org` the scope. */
  | { name: "search"; q: string; org: string | null }
  | { name: "memory"; orgId: string; team: string | null; project: string | null }
  | { name: "settings" }
  /**
   * Team skills (docs/22_skills.md): `#/skills[/:orgId[/:skill]]`. Without a workspace the page
   * opens the person's first; `?edit=1` and `?new=1` open the editor; `?project=&skill=` is a
   * link from a session's stream, where only the project is known.
   */
  | {
      name: "skills";
      orgId: string | null;
      skillId: string | null;
      edit: boolean;
      write: boolean;
      project: string | null;
      skill: string | null;
    }
  /**
   * Benchmarks (docs/27_benchmarks.md): `#/benchmarks[/:orgId[/:benchmark]]`. `?run=` opens one
   * run of the benchmark, `&vs=` a second one beside it.
   */
  | {
      name: "benchmarks";
      orgId: string | null;
      benchmarkId: string | null;
      run: string | null;
      vs: string | null;
    }
  /** An invitation link to a workspace: `#/join/<token>`. */
  | { name: "join"; token: string }
  /** The audit trail (docs/26_governance.md): `#/audit[/:orgId][?session=<id>]`. */
  | { name: "audit"; orgId: string | null; session: string | null };

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, "") || "/";
  const [pathPart = "/", query = ""] = raw.split("?");
  const parts = pathPart.split("/").filter(Boolean).map(decodeURIComponent);
  const params = new URLSearchParams(query);
  if (parts[0] === "p" && parts[1]) {
    if (parts[2] === "s" && parts[3])
      return {
        name: "session",
        projectId: parts[1],
        sessionId: parts[3],
        title: params.get("title"),
        file: params.get("file"),
        view: params.get("view"),
        resume: params.get("resume") === "1",
      };
    return { name: "fleet", projectId: parts[1] };
  }
  if (parts[0] === "m" && parts[1]) return { name: "management", teamId: parts[1] };
  if (parts[0] === "c" && parts[1])
    return {
      name: "chat",
      orgId: parts[1],
      groupId: parts[2] ?? null,
      newGroup: params.get("new") === "1",
      convene: params.get("convene") === "1",
      councilId: parts[2] && parts[3] === "council" && parts[4] ? parts[4] : null,
      instruct:
        parts[2] && parts[3] === "council" && parts[4] && parts[5] === "instruct" && parts[6]
          ? parts[6]
          : null,
    };
  if (parts[0] === "inbox") return { name: "inbox" };
  if (parts[0] === "memory" && parts[1])
    return {
      name: "memory",
      orgId: parts[1],
      team: params.get("team"),
      project: params.get("project"),
    };
  if (parts[0] === "skills")
    return {
      name: "skills",
      orgId: parts[1] ?? null,
      skillId: parts[2] ?? null,
      edit: params.get("edit") === "1",
      write: params.get("new") === "1",
      project: params.get("project"),
      skill: params.get("skill"),
    };
  if (parts[0] === "benchmarks")
    return {
      name: "benchmarks",
      orgId: parts[1] ?? null,
      benchmarkId: parts[2] ?? null,
      run: params.get("run"),
      vs: params.get("vs"),
    };
  if (parts[0] === "settings") return { name: "settings" };
  if (parts[0] === "audit")
    return { name: "audit", orgId: parts[1] ?? null, session: params.get("session") };
  if (parts[0] === "join" && parts[1]) return { name: "join", token: parts[1] };
  if (parts[0] === "approvals") return { name: "approvals" };
  if (parts[0] === "glance") return { name: "glance" };
  if (parts[0] === "auth" && parts[1] === "callback") return { name: "auth", query };
  if (parts[0] === "search")
    return { name: "search", q: params.get("q") ?? "", org: params.get("org") };
  return { name: "home" };
}

export const paths = {
  home: () => "#/",
  fleet: (projectId: string) => `#/p/${encodeURIComponent(projectId)}`,
  session: (projectId: string, sessionId: string, title?: string) =>
    `#/p/${encodeURIComponent(projectId)}/s/${encodeURIComponent(sessionId)}${
      title ? `?title=${encodeURIComponent(title)}` : ""
    }`,
  /** A session with the Work panel on a file, on its changes, or resumed (docs/23_work_panel.md). */
  work: (
    projectId: string,
    sessionId: string,
    at: { file?: string | null; view?: string | null; resume?: boolean } = {},
  ) => {
    const p = new URLSearchParams();
    if (at.file) p.set("file", at.file);
    if (at.view) p.set("view", at.view);
    if (at.resume) p.set("resume", "1");
    const q = p.toString();
    return `#/p/${encodeURIComponent(projectId)}/s/${encodeURIComponent(sessionId)}${q ? `?${q}` : ""}`;
  },
  management: (teamId: string) => `#/m/${encodeURIComponent(teamId)}`,
  chat: (orgId: string, groupId?: string | null) =>
    `#/c/${encodeURIComponent(orgId)}${groupId ? `/${encodeURIComponent(groupId)}` : ""}`,
  newGroup: (orgId: string) => `#/c/${encodeURIComponent(orgId)}?new=1`,
  /** The council: the convene sheet on a group, a council room, the instruct room with one model. */
  convene: (orgId: string, groupId: string) =>
    `#/c/${encodeURIComponent(orgId)}/${encodeURIComponent(groupId)}?convene=1`,
  council: (orgId: string, groupId: string, councilId: string) =>
    `#/c/${encodeURIComponent(orgId)}/${encodeURIComponent(groupId)}/council/${encodeURIComponent(councilId)}`,
  instruct: (orgId: string, groupId: string, councilId: string, profileId: string) =>
    `${paths.council(orgId, groupId, councilId)}/instruct/${encodeURIComponent(profileId)}`,
  inbox: () => "#/inbox",
  memory: (orgId: string, scope: { team?: string; project?: string } = {}) => {
    const p = new URLSearchParams();
    if (scope.team) p.set("team", scope.team);
    if (scope.project) p.set("project", scope.project);
    const q = p.toString();
    return `#/memory/${encodeURIComponent(orgId)}${q ? `?${q}` : ""}`;
  },
  settings: () => "#/settings",
  join: (token: string) => `#/join/${encodeURIComponent(token)}`,
  approvals: () => "#/approvals",
  glance: () => "#/glance",
  authCallback: () => "#/auth/callback",
  search: (q = "", org?: string | null) => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (org) p.set("org", org);
    const qs = p.toString();
    return `#/search${qs ? `?${qs}` : ""}`;
  },
};

export function navigate(href: string): void {
  location.hash = href.startsWith("#") ? href.slice(1) : href;
}

/** Go to `href` in place of the current entry, so Back does not return to a route that led nowhere. */
export function replaceRoute(href: string): void {
  location.replace(href.startsWith("#") ? href : `#${href}`);
}

const subscribe = (fn: () => void) => {
  addEventListener("hashchange", fn);
  return () => removeEventListener("hashchange", fn);
};
const read = () => location.hash;

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, read, () => "#/");
  return parseHash(hash);
}
