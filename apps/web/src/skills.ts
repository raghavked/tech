/**
 * Team skills (docs/22_skills.md): the web client's side of packages/server/src/skillsApi.ts.
 * The shapes the server answers, the calls, and the few pure helpers the Skills page, the
 * session's cards and the composer's prompt picker share.
 */
import { HttpError } from "./api.js";
import { copy } from "./copy.js";
import { authHeaders } from "./identity.js";
import { apiUrl } from "./shell.js";

export type SkillStatus = "proposed" | "active" | "retired";
export type SkillKind = "recipe" | "prompt";

export interface SkillCorrection {
  kind: "plan.revised" | "plan.rated" | "step.denied" | "step.rated" | "steered" | "asked";
  by: string;
  byName: string;
  text: string;
  about: string;
  turn: number;
  seq: number;
}

export interface SkillOrigin {
  kind: "hand" | "session" | "prompt" | "import";
  projectId: string | null;
  sessionId: string | null;
  sessionTitle: string;
  branch: string | null;
  turn: number | null;
  directive: string;
  corrections: SkillCorrection[];
  draftedBy: "model" | "assembled" | null;
  model: string;
  tokens: number;
  rating: number | null;
  from: string;
}

export interface SkillVersion {
  version: number;
  by: string;
  byName: string;
  at: string;
  name: string;
  description: string;
  body: string;
  note: string;
}

export interface SkillUse {
  projectId: string;
  sessionId: string;
  branch: string;
  turn: number;
  agent: string;
  at: string;
}

/** A skill as the list shows it. */
export interface SkillRow {
  id: string;
  name: string;
  description: string;
  body: string;
  kind: SkillKind;
  scope: { projectId: string | null };
  status: SkillStatus;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  keptBy: string | null;
  keptByName: string;
  keptAt: string | null;
  retiredBy: string | null;
  retiredByName: string;
  retiredAt: string | null;
  updatedAt: string;
  origin: SkillOrigin;
  version: number;
  useCount: number;
  versions: number;
  lastUsedAt: string | null;
}

/** One skill in full: its earlier versions and its latest uses too. */
export interface Skill extends Omit<SkillRow, "versions" | "lastUsedAt"> {
  history: SkillVersion[];
  uses: SkillUse[];
}

export interface SkillCan {
  propose: boolean;
  manage: boolean;
  admin: boolean;
}

export interface SkillsList {
  orgId: string;
  skills: SkillRow[];
  settings: { autoKeep: boolean };
  can: SkillCan;
}

export interface SavedPrompt {
  id: string;
  name: string;
  description: string;
  body: string;
  byName: string;
}

export interface PromptOffer {
  directive: string;
  directiveId: string;
  by: string;
  byName: string;
  turn: number;
  rating: number;
}

/** What a session shows of the library: its drafts, the prompt it may offer, the prompts to start from. */
export interface SessionSkills {
  proposals: SkillRow[];
  kept: SkillRow[];
  offer: PromptOffer | null;
  drafting: boolean;
  prompts: SavedPrompt[];
  can: SkillCan;
}

export interface SkillInput {
  name: string;
  description: string;
  body: string;
  kind?: SkillKind;
  projectId?: string | null;
  note?: string;
}

const base = (org: string, rest = "", user?: string) =>
  `/api/skills/${encodeURIComponent(org)}${rest}${user ? `?user=${encodeURIComponent(user)}` : ""}`;

async function read<T>(url: string): Promise<T> {
  const res = await fetch(apiUrl(url), {
    headers: { accept: "application/json", ...authHeaders() },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new HttpError(res.status, data.error ?? `${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

async function send<T>(method: "POST" | "PUT", url: string, body: unknown = {}): Promise<T> {
  const res = await fetch(apiUrl(url), {
    method,
    headers: { accept: "application/json", "content-type": "application/json", ...authHeaders() },
    body: JSON.stringify(body),
  }).catch((err: unknown) => {
    throw err instanceof TypeError ? new Error(copy.skills.unreachable) : err;
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new HttpError(res.status, data.error ?? `${res.status} ${res.statusText}`);
  return data;
}

const one = (org: string, id: string, rest = "", user?: string) =>
  base(org, `/${encodeURIComponent(id)}${rest}`, user);

export const skillsApi = {
  list: (org: string, user: string) => read<SkillsList>(base(org, "", user)),
  get: (org: string, user: string, id: string) =>
    read<{ skill: Skill; can: SkillCan }>(one(org, id, "", user)),
  create: (org: string, user: string, input: SkillInput) =>
    send<{ skill: Skill }>("POST", base(org, "", user), input),
  edit: (org: string, user: string, id: string, patch: Partial<SkillInput>) =>
    send<{ skill: Skill }>("PUT", one(org, id, "", user), patch),
  keep: (org: string, user: string, id: string) =>
    send<{ skill: Skill }>("POST", one(org, id, "/keep", user)),
  retire: (org: string, user: string, id: string) =>
    send<{ skill: Skill }>("POST", one(org, id, "/retire", user)),
  restore: (org: string, user: string, id: string) =>
    send<{ skill: Skill }>("POST", one(org, id, "/restore", user)),
  setAutoKeep: (org: string, user: string, autoKeep: boolean) =>
    send<SkillsList>("PUT", base(org, "/settings", user), { autoKeep }),
  exportBundle: (org: string, user: string) => read<unknown>(base(org, "/export", user)),
  importBundle: (org: string, user: string, body: { bundle: unknown } | { markdown: string }) =>
    send<{ imported: SkillRow[] }>("POST", base(org, "/import", user), body),
  session: (org: string, user: string, sessionId: string, branch: string) =>
    read<SessionSkills>(
      `${base(org, `/session/${encodeURIComponent(sessionId)}`, user)}&branch=${encodeURIComponent(branch)}`,
    ),
  savePrompt: (org: string, user: string, sessionId: string, branch: string, name: string) =>
    send<{ skill: Skill }>(
      "POST",
      `${base(org, `/session/${encodeURIComponent(sessionId)}/prompt`, user)}&branch=${encodeURIComponent(branch)}`,
      { name },
    ),
  /** The skill as a SKILL.md, for the Download button. */
  markdown: async (org: string, user: string, id: string): Promise<string> => {
    const res = await fetch(apiUrl(one(org, id, "/SKILL.md", user)), {
      headers: { ...authHeaders() },
    });
    if (!res.ok) throw new HttpError(res.status, `${res.status} ${res.statusText}`);
    return res.text();
  },
};

/** The routes of the Skills page. */
export const skillPaths = {
  list: (org?: string | null) => (org ? `#/skills/${encodeURIComponent(org)}` : "#/skills"),
  skill: (org: string, idOrName: string) =>
    `#/skills/${encodeURIComponent(org)}/${encodeURIComponent(idOrName)}`,
  edit: (org: string, id: string) => `${skillPaths.skill(org, id)}?edit=1`,
  write: (org: string) => `#/skills/${encodeURIComponent(org)}?new=1`,
  /** From a session's stream, where only the project is known: the page finds the workspace. */
  fromProject: (projectId: string, name: string) =>
    `#/skills?project=${encodeURIComponent(projectId)}&skill=${encodeURIComponent(name)}`,
  /** The session a skill came from (or was used in), opened at that turn. */
  sessionAt: (projectId: string, sessionId: string, turn: number | null) =>
    `#/p/${encodeURIComponent(projectId)}/s/${encodeURIComponent(sessionId)}${turn ? `?turn=${turn}` : ""}`,
};

/** The turn a session link asks to be opened at (`?turn=N` on the session's route), or null. */
export function turnOfHash(hash: string): number | null {
  const q = hash.split("?")[1] ?? "";
  const n = Number(new URLSearchParams(q).get("turn"));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Hand a text to the browser as a file to save. */
export function saveFile(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A date as the page says it: "24 Nov 2026"; empty for none. */
export function skillDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** A name as a skill carries it, while a person types: lower case, digits and hyphens. */
export function tidySkillName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64);
}

const SMALL_WORDS = new Set("a an the of for with to and in on by or as at".split(" "));

/** A name for a saved prompt from its first words that say something: "upload-rate-limiter-burst". */
export function promptNameOf(directive: string): string {
  const words = directive.split(/\s+/).filter((w) => !SMALL_WORDS.has(w.toLowerCase()));
  return tidySkillName(words.slice(0, 5).join(" ")).replace(/-+$/, "");
}

const DISMISSED_KEY = "henosis.skills.offers";

/** The prompt offers this person put away, by session and directive (kept in this browser). */
export function offerDismissed(sessionId: string, directiveId: string): boolean {
  try {
    const kept = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]") as string[];
    return kept.includes(`${sessionId}:${directiveId}`);
  } catch {
    return false;
  }
}

export function dismissOffer(sessionId: string, directiveId: string): void {
  try {
    const kept = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]") as string[];
    kept.push(`${sessionId}:${directiveId}`);
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(kept.slice(-200)));
  } catch {
    // private mode: put away for this page only
  }
}

/** The rail's glyph for skills on the 16 grid: a short list with its last line ticked. */
export const SKILL_ICON = "M3 3.5h10M3 8h6M3 12.5h3.5M9.5 11.5l1.75 1.75L14.5 9.5";
