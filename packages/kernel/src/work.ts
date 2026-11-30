/**
 * The work beside the conversation: what the log says about the files of a session.
 *
 * The workspace is state folded from the log (`workspace.changed` and `branch.merged` carry
 * path -> blob hash). This module reads the same events for the things a person asks of a
 * file: who wrote it last and in which turn, what it was before, and what caused the write
 * (the plan step that was running, or the direction the turn started from). Pure over a
 * branch's events, so the server, the CLI and the browser read one history.
 *
 * It also holds the two small formats that cross the wire as plain text: a workspace path a
 * person may write to, and the quoted reference to a passage of a file that a person puts in
 * front of a question or a change so the agent is steered about exactly those lines.
 */
import type { SessionEvent } from "@henosis/protocol";
import { applyChanges, type Tree } from "./workspace.js";

/** Who made a change, as the log names them. */
export interface ChangeAuthor {
  id: string;
  name: string;
  kind: "human" | "agent" | "system";
}

export interface FileChange {
  path: string;
  seq: number;
  eventId: string;
  by: ChangeAuthor;
  /** The agent turn it happened in; for a person's edit, the turn that was last started (0 before the first). */
  turn: number;
  /** Blob hashes before and after; null is "no file" (created, deleted). */
  before: string | null;
  after: string | null;
  /** A write to the workspace, or the result of uniting a branch. */
  via: "write" | "merge";
  /** The branch that was united in, for a merge. */
  source: string | null;
  /** The plan step that was running when the agent wrote it; null outside a plan. */
  step: { planId: string; index: number; of: number; title: string } | null;
  /** The direction the turn started from (the last one a person gave before it); null for a person's own edit. */
  directive: { id: string; author: string; text: string; scope: string } | null;
}

/** Every change to every file of a branch, oldest first, from the branch's events. */
export function workHistory(events: readonly SessionEvent[]): FileChange[] {
  const out: FileChange[] = [];
  let tree: Tree = {};
  let turn = 0;
  const actors = new Map<string, ChangeAuthor>();
  const author = (id: string): ChangeAuthor =>
    actors.get(id) ?? { id, name: id, kind: id === "system" ? "system" : "human" };
  let plan: { id: string; steps: { id: string; title: string }[] } | null = null;
  let running: number | null = null;
  // The last direction given, and the one the turn in progress started from.
  let last: FileChange["directive"] = null;
  let forTurn: FileChange["directive"] = null;
  for (const e of events) {
    switch (e.kind) {
      case "participant.joined":
        actors.set(e.payload.actor.id, {
          id: e.payload.actor.id,
          name: e.payload.actor.name,
          kind: e.payload.actor.kind,
        });
        break;
      case "directive.submitted":
        if (e.payload.input.mode === "steer" || e.payload.input.mode === "constrain")
          last = {
            id: e.payload.directiveId,
            author: e.actor,
            text: e.payload.input.text,
            scope: e.payload.input.scope,
          };
        break;
      case "agent.turn.started":
        turn = e.payload.turn;
        forTurn = last;
        break;
      case "plan.proposed":
        plan = {
          id: e.payload.planId,
          steps: e.payload.steps.map((s) => ({ id: s.id, title: s.title })),
        };
        running = null;
        break;
      case "plan.step.started":
        if (plan && plan.id === e.payload.planId) {
          const i = plan.steps.findIndex((s) => s.id === e.payload.stepId);
          running = i >= 0 ? i : running;
        }
        break;
      case "plan.step.completed":
        if (plan && plan.id === e.payload.planId) {
          const i = plan.steps.findIndex((s) => s.id === e.payload.stepId);
          if (i === running) running = null;
        }
        break;
      case "workspace.changed":
      case "branch.merged": {
        const changes = e.kind === "workspace.changed" ? e.payload.changes : e.payload.tree;
        const by = author(e.actor);
        const agent = by.kind === "agent";
        const stepAt = agent && plan && running !== null ? plan.steps[running] : undefined;
        for (const path of Object.keys(changes).sort()) {
          const after = changes[path] ?? null;
          const before = tree[path] ?? null;
          if (before === after) continue;
          out.push({
            path,
            seq: e.seq,
            eventId: e.id,
            by,
            turn,
            before,
            after,
            via: e.kind === "branch.merged" ? "merge" : "write",
            source: e.kind === "branch.merged" ? e.payload.source : null,
            step:
              stepAt && plan && running !== null
                ? { planId: plan.id, index: running, of: plan.steps.length, title: stepAt.title }
                : null,
            directive: agent ? forTurn : null,
          });
        }
        tree = applyChanges(tree, changes);
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** The last change to each path, for the files a tree holds: "who wrote it last, in which turn". */
export function lastWrites(changes: readonly FileChange[]): Map<string, FileChange> {
  const out = new Map<string, FileChange>();
  for (const c of changes) out.set(c.path, c);
  return out;
}

/**
 * A file across a span of the log: what it was before the first change in the span and what it
 * is after the last. One entry per path that ends different from how it began.
 */
export function netChanges(changes: readonly FileChange[]): FileChange[] {
  const first = new Map<string, FileChange>();
  const last = new Map<string, FileChange>();
  for (const c of changes) {
    if (!first.has(c.path)) first.set(c.path, c);
    last.set(c.path, c);
  }
  const out: FileChange[] = [];
  for (const [path, end] of last) {
    const start = first.get(path) as FileChange;
    if (start.before === end.after) continue;
    out.push({ ...end, before: start.before });
  }
  // Plain character order, not the machine's locale: every replica lists the same order.
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Every blob hash a branch's events ever named: what a reader of the session may ask for. */
export function blobHashesOf(events: readonly SessionEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    const changes =
      e.kind === "workspace.changed"
        ? e.payload.changes
        : e.kind === "branch.merged"
          ? e.payload.tree
          : null;
    if (!changes) continue;
    for (const h of Object.values(changes)) if (h) out.add(h);
  }
  return out;
}

export type FileKind = "document" | "page" | "code" | "data" | "text";

const DOCUMENT = new Set(["md", "markdown", "mdx"]);
const PAGE = new Set(["html", "htm"]);
const DATA = new Set(["json", "csv", "tsv", "yml", "yaml", "toml", "xml", "lock"]);
const CODE = new Set([
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "mts",
  "cts",
  "tsx",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cc",
  "cpp",
  "cs",
  "php",
  "sh",
  "bash",
  "sql",
  "css",
  "scss",
  "vue",
  "svelte",
]);

/** What a path is to a reader: a document to read, a page to preview, code, data, or plain text. */
export function fileKind(path: string): FileKind {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (DOCUMENT.has(ext)) return "document";
  if (PAGE.has(ext)) return "page";
  if (CODE.has(ext)) return "code";
  if (DATA.has(ext)) return "data";
  return "text";
}

/** The longest file a person writes through the session socket (a frame holds it with room to spare). */
export const MAX_EDIT_CHARS = 120_000;
export const MAX_PATH_CHARS = 240;

/**
 * A workspace path a person may write: relative, forward slashes, no `.` or `..` parts, no
 * control characters. Returns the path as the tree keys it, or null when it is not one.
 */
export function workspacePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const path = raw.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (!path || path.length > MAX_PATH_CHARS) return null;
  if (path.startsWith("/") || path.endsWith("/") || /^[A-Za-z]:/.test(path)) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f]/.test(path)) return null;
  for (const part of path.split("/")) if (part === "." || part === ".." || part === "") return null;
  return path;
}

// ---- a passage of a file, quoted in front of what a person says about it ---------------------

export interface PassageRef {
  /** `ask`: a question about the passage. `change`: a request to rewrite it. */
  intent: "ask" | "change";
  path: string;
  /** First and last line of the passage in the file (1-based, inclusive). */
  from: number;
  to: number;
  text: string;
}

/** The longest passage quoted whole; a longer one is cut and says so. */
export const MAX_PASSAGE_CHARS = 1200;

/**
 * The reference as the composer holds it and the agent reads it:
 *
 *   Change docs/guide.md, lines 12 to 14:
 *   > the passage
 *   > as it stands
 *
 * followed by what the person types. Plain text, so every model and every person reads it.
 */
export function passageRef(ref: PassageRef): string {
  const where = ref.from === ref.to ? `line ${ref.from}` : `lines ${ref.from} to ${ref.to}`;
  const cut =
    ref.text.length > MAX_PASSAGE_CHARS ? `${ref.text.slice(0, MAX_PASSAGE_CHARS)} […]` : ref.text;
  const quote = cut
    .split("\n")
    .map((l) => `> ${l}`.trimEnd())
    .join("\n");
  return `${ref.intent === "ask" ? "About" : "Change"} ${ref.path}, ${where}:\n${quote}\n\n`;
}

/** Read a reference back out of a direction; `note` is what the person wrote after it. */
export function parsePassageRef(text: string): (PassageRef & { note: string }) | null {
  const m = /^(About|Change) (.+), lines? (\d+)(?: to (\d+))?:\n((?:>.*(?:\n|$))+)/.exec(text);
  if (!m) return null;
  const from = Number(m[3]);
  const quote = (m[5] ?? "")
    .replace(/\n$/, "")
    .split("\n")
    .map((l) => l.replace(/^> ?/, ""))
    .join("\n");
  return {
    intent: m[1] === "About" ? "ask" : "change",
    path: m[2] as string,
    from,
    to: m[4] ? Number(m[4]) : from,
    text: quote,
    note: text.slice(m[0].length).trim(),
  };
}

/** The scope a direction about a file lands on: the path, cut to what a scope may hold. */
export function scopeOfPath(path: string): string {
  return path.length <= 64 ? path : `…${path.slice(-63)}`;
}
