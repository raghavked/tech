/**
 * Team skills: the library (docs/22_skills.md). A skill is a saved recipe for a kind of task
 * that every agent in the workspace can use: a name, a paragraph that says when it applies,
 * and a body of instructions in Markdown. Team memory keeps facts; a skill keeps how to do a
 * task. A skill of kind `prompt` is a starting prompt a teammate got right the first time,
 * kept for the others to start from.
 *
 * Skills belong to one workspace (an org). They live in the `skills` document of the store,
 * one entry per workspace, and nothing here reads one workspace's skills for another: every
 * method takes the workspace id, and the access a session's agent is handed is bound to the
 * workspace its project is in.
 *
 * A skill is `proposed` (drafted from a session or written by a member, waiting for a lead),
 * `active` (told to every agent in scope from its next turn) or `retired`. Every edit keeps
 * the body it replaced, and every reading by an agent is recorded as a use.
 */
import { randomBytes } from "node:crypto";
import {
  renderSkillBody,
  type SkillAccess,
  type SkillListing,
  skillOverlap,
} from "@henosis/runner";
import { z } from "zod";
import type { LiveStore } from "./store/index.js";

export const SKILLS_DOC = "skills";

export const MAX_SKILLS_PER_WORKSPACE = 500;
export const MAX_SKILL_NAME = 64;
export const MAX_SKILL_DESCRIPTION = 1024;
export const MAX_SKILL_BODY = 40_000;
/** How many earlier bodies a skill keeps, and how many of its latest uses. */
export const MAX_SKILL_VERSIONS = 50;
export const MAX_SKILL_USES = 100;
/** How many spans a workspace remembers having drafted from (the oldest go first). */
const MAX_DRAFTED_SPANS = 2000;

/** A skill covers a directive when they share two words and six tenths of the smaller word set. */
export const COVER_SHARED = 2;
export const COVER_SHARE = 0.6;

export const SkillStatus = z.enum(["proposed", "active", "retired"]);
export type SkillStatus = z.infer<typeof SkillStatus>;
export const SkillKind = z.enum(["recipe", "prompt"]);
export type SkillKind = z.infer<typeof SkillKind>;

/** One thing a person corrected in the session a skill was drawn from. */
export const SkillCorrection = z.object({
  /** The signal in the log: a plan sent back or rated low, a step denied or rated low, a steer mid-turn, an ask. */
  kind: z.enum(["plan.revised", "plan.rated", "step.denied", "step.rated", "steered", "asked"]),
  by: z.string(),
  byName: z.string().default(""),
  /** What the person said with it (a note, a steer); empty when they said nothing. */
  text: z.string().default(""),
  /** What it was about, in words: "the plan", "deploy to production". */
  about: z.string().default(""),
  turn: z.number().int().default(0),
  seq: z.number().int().default(0),
});
export type SkillCorrection = z.infer<typeof SkillCorrection>;

/** Where a skill came from. */
export const SkillOrigin = z.object({
  /** `hand`: written on the Skills page. `session`: drafted from a correction. `prompt`: a saved prompt. `import`: a bundle or a SKILL.md. */
  kind: z.enum(["hand", "session", "prompt", "import"]).default("hand"),
  projectId: z.string().nullable().default(null),
  sessionId: z.string().nullable().default(null),
  sessionTitle: z.string().default(""),
  branch: z.string().nullable().default(null),
  /** The turn the span ended on, so the session can be opened there. */
  turn: z.number().int().nullable().default(null),
  /** The directive the session was working on. */
  directive: z.string().default(""),
  corrections: z.array(SkillCorrection).default([]),
  /** How the draft was written: by the workspace's own model, or assembled from the log. */
  draftedBy: z.enum(["model", "assembled"]).nullable().default(null),
  /** The model that wrote the draft, and what the call cost, when one did. */
  model: z.string().default(""),
  tokens: z.number().int().min(0).default(0),
  /** The spans of the log the draft was drawn from (capture's own keys). */
  spans: z.array(z.string()).default([]),
  /** A saved prompt: the rating it was approved with. */
  rating: z.number().nullable().default(null),
  /** An import: where the file said it came from. */
  from: z.string().default(""),
});
export type SkillOrigin = z.infer<typeof SkillOrigin>;

/** What a skill said before an edit. */
export const SkillVersion = z.object({
  version: z.number().int().min(1),
  by: z.string(),
  byName: z.string().default(""),
  at: z.string(),
  name: z.string(),
  description: z.string(),
  body: z.string(),
  note: z.string().default(""),
});
export type SkillVersion = z.infer<typeof SkillVersion>;

/** One reading of a skill by an agent. */
export const SkillUse = z.object({
  projectId: z.string(),
  sessionId: z.string(),
  branch: z.string().default("main"),
  turn: z.number().int().default(0),
  agent: z.string().default("agent"),
  at: z.string(),
});
export type SkillUse = z.infer<typeof SkillUse>;

export const Skill = z.object({
  id: z.string().min(1),
  /** Lower case, digits and hyphens: the name agents call it by, and its folder in an export. */
  name: z.string().min(1).max(MAX_SKILL_NAME),
  /** One paragraph: when to use it. This is what an agent is told before it reads the body. */
  description: z.string().max(MAX_SKILL_DESCRIPTION).default(""),
  /** The instructions, in Markdown. */
  body: z.string().max(MAX_SKILL_BODY).default(""),
  kind: SkillKind.default("recipe"),
  /** The whole workspace (`projectId` null) or one project. */
  scope: z.object({ projectId: z.string().nullable().default(null) }).default({ projectId: null }),
  status: SkillStatus,
  createdBy: z.string(),
  createdByName: z.string().default(""),
  createdAt: z.string(),
  /** Who made it active, and when; `auto` when the workspace keeps drafts automatically. */
  keptBy: z.string().nullable().default(null),
  keptByName: z.string().default(""),
  keptAt: z.string().nullable().default(null),
  retiredBy: z.string().nullable().default(null),
  retiredByName: z.string().default(""),
  retiredAt: z.string().nullable().default(null),
  updatedAt: z.string(),
  origin: SkillOrigin.default({}),
  /** 1 when written; one more with every edit. */
  version: z.number().int().min(1).default(1),
  /** The earlier versions, oldest first. */
  history: z.array(SkillVersion).default([]),
  /** The latest uses, oldest first; `useCount` counts every one. */
  uses: z.array(SkillUse).default([]),
  useCount: z.number().int().min(0).default(0),
});
export type Skill = z.infer<typeof Skill>;

const OrgSkills = z.object({
  /** Drafts from sessions become active without a person's Keep. Off unless an admin turns it on. */
  autoKeep: z.boolean().default(false),
  skills: z.array(Skill).default([]),
  /** The spans capture already looked at, so nothing is drafted twice from one. */
  drafted: z.array(z.string()).default([]),
});
type OrgSkills = z.infer<typeof OrgSkills>;

const SkillsFile = z.object({ orgs: z.record(z.string(), OrgSkills).default({}) });
type SkillsFile = z.infer<typeof SkillsFile>;

/** A person (or the system) doing something to a skill. */
export interface SkillActor {
  id: string;
  name: string;
}

export class SkillError extends Error {
  constructor(
    readonly code: "invalid" | "not_found" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "SkillError";
  }
}

/** A name as a skill carries it: lower case, digits and hyphens, at most 64 characters. */
export function cleanSkillName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SKILL_NAME)
    .replace(/-+$/g, "");
}

const text = (raw: unknown, max: number): string =>
  typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").trim().slice(0, max) : "";

/** What a person (or capture) writes when making a skill. */
export interface SkillInput {
  name: string;
  description: string;
  body: string;
  kind?: SkillKind | undefined;
  projectId?: string | null | undefined;
  origin?: Partial<SkillOrigin> | undefined;
}

// ---- the open format: SKILL.md --------------------------------------------------------------

/** A YAML scalar for a front matter value: plain when it can be, double-quoted otherwise. */
function yamlScalar(value: string): string {
  const one = value.replace(/\s+/g, " ").trim();
  if (/^[A-Za-z0-9][A-Za-z0-9 ,.()/_+-]*$/.test(one) && !/:\s|\s#/.test(one)) return one;
  return JSON.stringify(one);
}

/**
 * A skill as a `SKILL.md`: YAML front matter with `name` and `description`, then the body.
 * This is the open format other tools read; a skill folder is named after `name`.
 */
export function skillMarkdown(s: Pick<Skill, "name" | "description" | "body">): string {
  return `---\nname: ${s.name}\ndescription: ${yamlScalar(s.description)}\n---\n\n${s.body.trim()}\n`;
}

/** The front matter values this reads: plain, quoted, and block (`|`, `>`) scalars. */
function frontMatter(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = block.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = (lines[i] ?? "").match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!m) continue;
    const key = (m[1] as string).toLowerCase();
    let value = (m[2] ?? "").trim();
    if (/^[|>][+-]?$/.test(value)) {
      const folded = value.startsWith(">");
      const parts: string[] = [];
      while (i + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[i + 1] ?? "")) {
        i += 1;
        parts.push((lines[i] ?? "").trim());
      }
      value = parts.join(folded ? " " : "\n").trim();
    } else if (value.startsWith('"')) {
      try {
        value = String(JSON.parse(value));
      } catch {
        value = value.replace(/^"|"$/g, "");
      }
    } else if (value.startsWith("'")) {
      value = value.replace(/^'|'$/g, "").replace(/''/g, "'");
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    out[key] = value;
  }
  return out;
}

/** Read a `SKILL.md`. Throws a `SkillError` when it has no front matter with a name and a description. */
export function parseSkillMarkdown(raw: string): {
  name: string;
  description: string;
  body: string;
} {
  const src = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const m = src.match(/^\s*---\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
  if (!m)
    throw new SkillError(
      "invalid",
      "A SKILL.md starts with front matter between two --- lines that holds a name and a description.",
    );
  const fm = frontMatter(m[1] ?? "");
  const name = cleanSkillName(fm.name ?? "");
  const description = text(fm.description ?? "", MAX_SKILL_DESCRIPTION);
  if (!name) throw new SkillError("invalid", "The front matter needs a name.");
  if (!description) throw new SkillError("invalid", "The front matter needs a description.");
  return { name, description, body: text(m[2] ?? "", MAX_SKILL_BODY) };
}

/** One skill in an exported bundle. */
export interface SkillBundleEntry {
  name: string;
  description: string;
  body: string;
  kind: SkillKind;
  status: SkillStatus;
  scope: "workspace" | "project";
  version: number;
  /** Where the folder's file goes when the bundle is unpacked: `<name>/SKILL.md`. */
  file: string;
  /** The same skill as a SKILL.md. */
  markdown: string;
}

export interface SkillBundle {
  format: "henosis.skills";
  version: 1;
  exportedAt: string;
  workspace: { id: string; name: string };
  skills: SkillBundleEntry[];
}

// ---- the registry ---------------------------------------------------------------------------

/** Names a skill cannot carry: the library's own routes (skillsApi.ts). */
const RESERVED_NAMES = ["settings", "export", "import", "session"];

export class SkillRegistry {
  private file: SkillsFile;

  constructor(private readonly store: LiveStore) {
    this.file = this.read();
  }

  private read(): SkillsFile {
    const doc = this.store.readDoc(SKILLS_DOC);
    return doc ? SkillsFile.parse(doc) : { orgs: {} };
  }

  /** Read the document again from the store (another instance may have written it). */
  reload(): void {
    this.file = this.read();
  }

  private org(orgId: string): OrgSkills {
    let o = this.file.orgs[orgId];
    if (!o) {
      o = { autoKeep: false, skills: [], drafted: [] };
      this.file.orgs[orgId] = o;
    }
    return o;
  }

  private persist(): void {
    this.store.writeDoc(SKILLS_DOC, this.file);
  }

  /** Every skill of a workspace, newest first. */
  list(orgId: string): Skill[] {
    return [...(this.file.orgs[orgId]?.skills ?? [])].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  /** A skill of this workspace by id, or by name (an active one first); null when it has none. */
  get(orgId: string, idOrName: string): Skill | null {
    const all = this.file.orgs[orgId]?.skills ?? [];
    const byId = all.find((s) => s.id === idOrName);
    if (byId) return byId;
    const named = all.filter((s) => s.name === idOrName);
    return (
      named.find((s) => s.status === "active") ??
      named.find((s) => s.status === "proposed") ??
      named[0] ??
      null
    );
  }

  private need(orgId: string, id: string): Skill {
    const s = (this.file.orgs[orgId]?.skills ?? []).find((x) => x.id === id);
    if (!s) throw new SkillError("not_found", "That skill does not exist.");
    return s;
  }

  autoKeep(orgId: string): boolean {
    return this.file.orgs[orgId]?.autoKeep ?? false;
  }

  setAutoKeep(orgId: string, on: boolean): void {
    this.org(orgId).autoKeep = on;
    this.persist();
  }

  /** A name nothing live in the workspace carries yet: the one asked for, or it with -2, -3… */
  private freeName(orgId: string, wanted: string, except?: string): string {
    const taken = new Set([
      // The words the routes beside a skill's own are spelled with.
      ...RESERVED_NAMES,
      ...(this.file.orgs[orgId]?.skills ?? [])
        .filter((s) => s.status !== "retired" && s.id !== except)
        .map((s) => s.name),
    ]);
    if (!taken.has(wanted)) return wanted;
    for (let n = 2; ; n++) {
      const tail = `-${n}`;
      const next = `${wanted.slice(0, MAX_SKILL_NAME - tail.length)}${tail}`;
      if (!taken.has(next)) return next;
    }
  }

  /** Make a skill. `status` is decided by the caller: a member proposes, a lead's is active. */
  create(
    orgId: string,
    input: SkillInput,
    by: SkillActor,
    status: "proposed" | "active",
    now: string = new Date().toISOString(),
  ): Skill {
    const o = this.org(orgId);
    if (o.skills.length >= MAX_SKILLS_PER_WORKSPACE)
      throw new SkillError(
        "conflict",
        `A workspace keeps at most ${MAX_SKILLS_PER_WORKSPACE} skills. Retire some first.`,
      );
    const name = cleanSkillName(input.name);
    if (!name) throw new SkillError("invalid", "A skill needs a name.");
    const description = text(input.description, MAX_SKILL_DESCRIPTION);
    if (!description)
      throw new SkillError("invalid", "A skill needs a description that says when to use it.");
    const body = text(input.body, MAX_SKILL_BODY);
    if (!body) throw new SkillError("invalid", "A skill needs a body.");
    const skill = Skill.parse({
      id: `sk_${randomBytes(6).toString("hex")}`,
      name: this.freeName(orgId, name),
      description,
      body,
      kind: input.kind ?? "recipe",
      scope: { projectId: input.projectId ?? null },
      status,
      createdBy: by.id,
      createdByName: by.name,
      createdAt: now,
      ...(status === "active" ? { keptBy: by.id, keptByName: by.name, keptAt: now } : {}),
      updatedAt: now,
      origin: input.origin ?? {},
    });
    o.skills.push(skill);
    this.persist();
    return skill;
  }

  /** Change a skill; what it said before is kept as a version. */
  edit(
    orgId: string,
    id: string,
    patch: {
      name?: string | undefined;
      description?: string | undefined;
      body?: string | undefined;
      projectId?: string | null | undefined;
      note?: string | undefined;
    },
    by: SkillActor,
    now: string = new Date().toISOString(),
  ): Skill {
    const s = this.need(orgId, id);
    const name = patch.name === undefined ? s.name : cleanSkillName(patch.name);
    const description =
      patch.description === undefined
        ? s.description
        : text(patch.description, MAX_SKILL_DESCRIPTION);
    const body = patch.body === undefined ? s.body : text(patch.body, MAX_SKILL_BODY);
    if (!name) throw new SkillError("invalid", "A skill needs a name.");
    if (!description)
      throw new SkillError("invalid", "A skill needs a description that says when to use it.");
    if (!body) throw new SkillError("invalid", "A skill needs a body.");
    const words = name !== s.name || description !== s.description || body !== s.body;
    if (words) {
      s.history.push({
        version: s.version,
        by: by.id,
        byName: by.name,
        at: now,
        name: s.name,
        description: s.description,
        body: s.body,
        note: text(patch.note ?? "", 400),
      });
      if (s.history.length > MAX_SKILL_VERSIONS)
        s.history.splice(0, s.history.length - MAX_SKILL_VERSIONS);
      s.version += 1;
      s.name = name === s.name ? name : this.freeName(orgId, name, s.id);
      s.description = description;
      s.body = body;
    }
    if (patch.projectId !== undefined) s.scope = { projectId: patch.projectId };
    s.updatedAt = now;
    this.persist();
    return s;
  }

  /** Make a proposal (or a retired skill) active: told to every agent in scope from its next turn. */
  keep(orgId: string, id: string, by: SkillActor, now: string = new Date().toISOString()): Skill {
    const s = this.need(orgId, id);
    if (s.status === "active") return s;
    s.name = this.freeName(orgId, s.name, s.id);
    s.status = "active";
    s.keptBy = by.id;
    s.keptByName = by.name;
    s.keptAt = now;
    s.retiredBy = null;
    s.retiredByName = "";
    s.retiredAt = null;
    s.updatedAt = now;
    this.persist();
    return s;
  }

  /** Take a skill out of use (a proposal dismissed, an active one retired). It stays readable. */
  retire(orgId: string, id: string, by: SkillActor, now: string = new Date().toISOString()): Skill {
    const s = this.need(orgId, id);
    if (s.status === "retired") return s;
    s.status = "retired";
    s.retiredBy = by.id;
    s.retiredByName = by.name;
    s.retiredAt = now;
    s.updatedAt = now;
    this.persist();
    return s;
  }

  /** The active skills an agent in a project is told of: the project's own first, then the most used. */
  inScope(orgId: string, projectId: string | null, kind: SkillKind = "recipe"): Skill[] {
    return (this.file.orgs[orgId]?.skills ?? [])
      .filter((s) => s.status === "active" && s.kind === kind)
      .filter((s) => s.scope.projectId === null || s.scope.projectId === projectId)
      .sort(
        (a, b) =>
          Number(b.scope.projectId !== null) - Number(a.scope.projectId !== null) ||
          b.useCount - a.useCount ||
          a.name.localeCompare(b.name),
      );
  }

  /** Record that an agent read a skill. */
  recordUse(orgId: string, id: string, use: SkillUse): void {
    const s = (this.file.orgs[orgId]?.skills ?? []).find((x) => x.id === id);
    if (!s) return;
    s.uses.push(use);
    if (s.uses.length > MAX_SKILL_USES) s.uses.splice(0, s.uses.length - MAX_SKILL_USES);
    s.useCount += 1;
    this.persist();
  }

  /**
   * The skills of one workspace as one session's agent reaches them. The access is bound to
   * the workspace here, once: nothing a model says can name another workspace's skill.
   */
  accessFor(orgId: string, projectId: string, sessionId: string): SkillAccess {
    return {
      list: (): SkillListing[] =>
        this.inScope(orgId, projectId).map((s) => ({ name: s.name, description: s.description })),
      read: (name, at) => {
        const s = this.inScope(orgId, projectId).find((x) => x.name === cleanSkillName(name));
        if (!s) throw new Error(`no skill named ${name} is in use here`);
        this.recordUse(orgId, s.id, {
          projectId,
          sessionId,
          branch: at.branch,
          turn: at.turn,
          agent: at.agentId,
          at: new Date().toISOString(),
        });
        return renderSkillBody(s);
      },
    };
  }

  /**
   * The skill that already covers a directive, or null: an active or proposed recipe in scope
   * whose name, description and own directive share enough words with it (COVER_*).
   */
  covering(orgId: string, projectId: string | null, directive: string): Skill | null {
    for (const s of this.file.orgs[orgId]?.skills ?? []) {
      if (s.status === "retired" || s.kind !== "recipe") continue;
      if (s.scope.projectId !== null && s.scope.projectId !== projectId) continue;
      const { shared, share } = skillOverlap(
        directive,
        `${s.name} ${s.description} ${s.origin.directive}`,
      );
      if (shared >= COVER_SHARED && share >= COVER_SHARE) return s;
    }
    return null;
  }

  /** Whether capture already looked at a span of a session's log. */
  seenSpan(orgId: string, key: string): boolean {
    return this.file.orgs[orgId]?.drafted.includes(key) ?? false;
  }

  /** Remember spans as looked at, so nothing is drafted from them again. */
  markSpans(orgId: string, keys: string[]): void {
    if (keys.length === 0) return;
    const o = this.org(orgId);
    for (const k of keys) if (!o.drafted.includes(k)) o.drafted.push(k);
    if (o.drafted.length > MAX_DRAFTED_SPANS)
      o.drafted.splice(0, o.drafted.length - MAX_DRAFTED_SPANS);
    this.persist();
  }

  /** Every skill that is not retired, as a bundle: one entry per skill, each with its SKILL.md. */
  exportBundle(
    orgId: string,
    workspaceName: string,
    now: string = new Date().toISOString(),
  ): SkillBundle {
    return {
      format: "henosis.skills",
      version: 1,
      exportedAt: now,
      workspace: { id: orgId, name: workspaceName },
      skills: this.list(orgId)
        .filter((s) => s.status !== "retired")
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((s) => ({
          name: s.name,
          description: s.description,
          body: s.body,
          kind: s.kind,
          status: s.status,
          scope: s.scope.projectId ? ("project" as const) : ("workspace" as const),
          version: s.version,
          file: `${s.name}/SKILL.md`,
          markdown: skillMarkdown(s),
        })),
    };
  }

  /**
   * Take in a bundle's skills (or one SKILL.md). What a file says of status, scope or origin
   * is not taken on trust: every import is for the whole workspace, at the status the caller
   * may give. Returns the skills made.
   */
  importSkills(
    orgId: string,
    entries: { name: string; description: string; body: string; kind?: SkillKind | undefined }[],
    by: SkillActor,
    status: "proposed" | "active",
    from: string,
  ): Skill[] {
    const o = this.org(orgId);
    if (o.skills.length + entries.length > MAX_SKILLS_PER_WORKSPACE)
      throw new SkillError(
        "conflict",
        `A workspace keeps at most ${MAX_SKILLS_PER_WORKSPACE} skills. Retire some first.`,
      );
    return entries.map((e) =>
      this.create(orgId, { ...e, origin: { kind: "import", from: text(from, 200) } }, by, status),
    );
  }
}

/** The entries of an import body: a bundle (`skills: [...]`), or one SKILL.md (`markdown`). */
export function importEntries(body: Record<string, unknown>): {
  entries: { name: string; description: string; body: string; kind?: SkillKind }[];
  from: string;
} {
  if (typeof body.markdown === "string")
    return { entries: [parseSkillMarkdown(body.markdown)], from: "SKILL.md" };
  const bundle = (body.bundle ?? body) as Record<string, unknown>;
  const list = bundle.skills;
  if (!Array.isArray(list))
    throw new SkillError(
      "invalid",
      "An import is a bundle with a list of skills, or the text of one SKILL.md.",
    );
  if (list.length === 0) throw new SkillError("invalid", "That bundle holds no skills.");
  if (list.length > MAX_SKILLS_PER_WORKSPACE)
    throw new SkillError("invalid", "That bundle holds too many skills.");
  const ws = bundle.workspace as { name?: unknown } | undefined;
  const from = typeof ws?.name === "string" ? ws.name : "a bundle";
  const entries = list.map((raw, i) => {
    const e = (raw ?? {}) as Record<string, unknown>;
    // An entry is its own fields, or the SKILL.md it carries.
    if (typeof e.body !== "string" && typeof e.markdown === "string")
      return parseSkillMarkdown(e.markdown);
    const name = cleanSkillName(e.name);
    if (!name || typeof e.description !== "string" || typeof e.body !== "string")
      throw new SkillError(
        "invalid",
        `Skill ${i + 1} of the bundle needs a name, a description and a body.`,
      );
    return {
      name,
      description: e.description,
      body: e.body,
      ...(e.kind === "prompt" ? { kind: "prompt" as const } : {}),
    };
  });
  return { entries, from };
}
