/**
 * What the Work panel knows and remembers, apart from how it is drawn (WorkPanel.tsx).
 *
 * - Content: the session's log gives the hash of every file at every point; the content of a
 *   hash is asked of the server once (`/api/projects/:p/sessions/:s/blobs`) and kept for the
 *   page's life, since a hash never means anything else.
 * - Layout: beside the stream when the window has room for a readable stream and the panel,
 *   a sheet when it has not (`workLayout`, the numbers written once here).
 * - Memory, per person on this browser: whether the panel is open, and for each file the
 *   version they last read, which is what "changed since you read it" is measured from.
 */
import { type FileChange, fileKind, netChanges } from "@henosis/kernel";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getJson } from "../api.js";
import type { Frame } from "../breakpoints.js";

// ---- content by hash ----------------------------------------------------------------------------

/** `undefined`: not asked yet or on its way. `null`: the server does not hold it. */
export type Content = string | null | undefined;

interface BlobsResponse {
  blobs: Record<string, string | null>;
  more: string[];
}

const blobs = new Map<string, string | null>();
const asked = new Set<string>();
const failed = new Set<string>();
const blobListeners = new Set<() => void>();
let blobVersion = 0;
const PER_REQUEST = 24;

const keyOf = (projectId: string, sessionId: string, hash: string) =>
  `${projectId}/${sessionId}/${hash}`;

function bump(): void {
  blobVersion += 1;
  for (const fn of blobListeners) fn();
}

async function load(projectId: string, sessionId: string, hashes: string[]): Promise<void> {
  const enc = encodeURIComponent;
  let rest = hashes;
  // The server may answer part of a long list and name the rest; ask until none is left.
  for (let round = 0; rest.length && round < 8; round++) {
    const now = rest.slice(0, PER_REQUEST);
    try {
      const r = await getJson<BlobsResponse>(
        `/api/projects/${enc(projectId)}/sessions/${enc(sessionId)}/blobs?h=${now.join(",")}`,
      );
      for (const h of now) {
        if (r.more.includes(h)) continue;
        blobs.set(keyOf(projectId, sessionId, h), r.blobs[h] ?? null);
      }
      rest = [...r.more.filter((h) => now.includes(h)), ...rest.slice(PER_REQUEST)];
    } catch {
      for (const h of rest) {
        failed.add(keyOf(projectId, sessionId, h));
        asked.delete(keyOf(projectId, sessionId, h));
      }
      rest = [];
    }
    bump();
  }
  // Still unanswered after every round: say so, rather than load for ever.
  if (rest.length) {
    for (const h of rest) {
      failed.add(keyOf(projectId, sessionId, h));
      asked.delete(keyOf(projectId, sessionId, h));
    }
    bump();
  }
}

/** Ask for the content of `hashes` (those not held or asked for yet). */
export function requestBlobs(projectId: string, sessionId: string, hashes: readonly string[]) {
  const want = [...new Set(hashes)].filter((h) => {
    const k = keyOf(projectId, sessionId, h);
    return !blobs.has(k) && !asked.has(k);
  });
  if (want.length === 0) return;
  for (const h of want) {
    asked.add(keyOf(projectId, sessionId, h));
    failed.delete(keyOf(projectId, sessionId, h));
  }
  void load(projectId, sessionId, want);
}

export interface Blobs {
  /** The content of a hash; undefined while it loads, null when the server no longer holds it. */
  get: (hash: string | null) => Content;
  /** The read of this hash failed (the server did not answer); `retry` asks again. */
  failed: (hash: string | null) => boolean;
  retry: () => void;
}

/** The contents of `hashes`, asked for as they are named and kept once answered. */
export function useBlobs(
  projectId: string,
  sessionId: string,
  hashes: readonly (string | null | undefined)[],
): Blobs {
  const version = useSyncExternalStore(
    (fn) => {
      blobListeners.add(fn);
      return () => blobListeners.delete(fn);
    },
    () => blobVersion,
    () => 0,
  );
  const list = hashes.filter((h): h is string => typeof h === "string" && h.length > 0);
  const wanted = list.join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `wanted` names the list
  useEffect(() => {
    requestBlobs(projectId, sessionId, list);
  }, [projectId, sessionId, wanted]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is what the store bumps
  return useMemo(
    () => ({
      get: (hash) => (hash === null ? null : blobs.get(keyOf(projectId, sessionId, hash))),
      failed: (hash) => hash !== null && failed.has(keyOf(projectId, sessionId, hash)),
      retry: () => {
        const again = list.filter((h) => failed.has(keyOf(projectId, sessionId, h)));
        for (const h of again) failed.delete(keyOf(projectId, sessionId, h));
        requestBlobs(projectId, sessionId, again);
      },
    }),
    [projectId, sessionId, version, wanted],
  );
}

/** For the tests: forget everything read. */
export function resetBlobs(): void {
  blobs.clear();
  asked.clear();
  failed.clear();
  bump();
}

// ---- the tree -----------------------------------------------------------------------------------

export interface TreeNode {
  name: string;
  /** The full path of a file, or of a folder (no trailing slash). */
  path: string;
  file: boolean;
  children: TreeNode[];
}

/** The workspace as folders and files: folders first, each level in name order. */
export function buildTree(paths: readonly string[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", file: false, children: [] };
  for (const path of [...paths].sort()) {
    const parts = path.split("/");
    let at = root;
    parts.forEach((name, i) => {
      const last = i === parts.length - 1;
      const full = parts.slice(0, i + 1).join("/");
      let next = at.children.find((c) => c.name === name && c.file === last);
      if (!next) {
        next = { name, path: full, file: last, children: [] };
        at.children.push(next);
      }
      at = next;
    });
  }
  const order = (n: TreeNode) => {
    n.children.sort((a, b) => Number(a.file) - Number(b.file) || a.name.localeCompare(b.name));
    n.children.forEach(order);
  };
  order(root);
  return root.children;
}

/** The tree as the rows a list draws, folders that are shut leaving their children out. */
export function flattenTree(
  nodes: readonly TreeNode[],
  shut: ReadonlySet<string>,
  depth = 0,
): { node: TreeNode; depth: number }[] {
  const out: { node: TreeNode; depth: number }[] = [];
  for (const node of nodes) {
    out.push({ node, depth });
    if (!node.file && !shut.has(node.path))
      out.push(...flattenTree(node.children, shut, depth + 1));
  }
  return out;
}

// ---- the changes --------------------------------------------------------------------------------

export interface ChangeGroup {
  /** The file from before the span to after it; `by`, `step` and `directive` are the last change's. */
  net: FileChange;
  /** Every change to the file inside the span, oldest first. */
  changes: FileChange[];
}

/**
 * What changed in a span of the session, by file: one turn (`turn`), or the whole session
 * (`turn` null). A person's edit counts under the turn that was last started when they made it.
 */
export function changesIn(history: readonly FileChange[], turn: number | null): ChangeGroup[] {
  const span = turn === null ? history : history.filter((c) => c.turn === turn);
  return netChanges(span).map((net) => ({
    net,
    changes: span.filter((c) => c.path === net.path),
  }));
}

/** The turns in which something changed, oldest first, with how many files each touched. */
export function turnsWithChanges(
  history: readonly FileChange[],
): { turn: number; files: number }[] {
  const by = new Map<number, Set<string>>();
  for (const c of history) {
    const set = by.get(c.turn) ?? new Set<string>();
    set.add(c.path);
    by.set(c.turn, set);
  }
  return [...by].sort((a, b) => a[0] - b[0]).map(([turn, set]) => ({ turn, files: set.size }));
}

/** How a file opens when nothing says otherwise: a document reads, a page previews, the rest show their source. */
export type FileView = "document" | "preview" | "source";
export function defaultView(path: string): FileView {
  const kind = fileKind(path);
  return kind === "document" ? "document" : kind === "page" ? "preview" : "source";
}

/** The views a file offers, in the order the segment shows them. */
export function viewsOf(path: string): FileView[] {
  const kind = fileKind(path);
  return kind === "document"
    ? ["document", "source"]
    : kind === "page"
      ? ["preview", "source"]
      : ["source"];
}

// ---- the layout ---------------------------------------------------------------------------------

/** The stream is never squeezed under this; below it the panel is a sheet over the stream. */
export const STREAM_MIN = 460;
export const PANEL_MIN = 380;
export const PANEL_MAX = 760;
/** The Team | Details drawer's width beside the stream (`--drawer-w`). */
export const DRAWER_WIDTH = 340;

export type WorkLayout = { mode: "docked"; width: number } | { mode: "sheet" };

/**
 * Where the panel goes for a body `width` (the main column without the rail): beside the
 * stream at a little under half, as long as the stream keeps `STREAM_MIN`; otherwise a sheet.
 * With the drawer open the drawer's width is taken off first.
 */
export function workLayout(width: number, drawerOpen: boolean, frame: Frame): WorkLayout {
  if (frame === "phone" || frame === "overlay") return { mode: "sheet" };
  const room = width - (drawerOpen ? DRAWER_WIDTH : 0);
  if (room - STREAM_MIN < PANEL_MIN) return { mode: "sheet" };
  const width_ = Math.round(
    Math.min(Math.max(room * 0.48, PANEL_MIN), PANEL_MAX, room - STREAM_MIN),
  );
  return { mode: "docked", width: width_ };
}

/** The width of an element, re-read as it is resized; 0 until it is measured. */
export function useWidth(selector: string): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return;
    const read = () => setWidth(Math.round(el.getBoundingClientRect().width));
    read();
    if (typeof ResizeObserver === "undefined") {
      addEventListener("resize", read);
      return () => removeEventListener("resize", read);
    }
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [selector]);
  return width;
}

// ---- what a person's browser remembers ----------------------------------------------------------

const OPEN_KEY = "henosis.work.open";
const SEEN_KEY = "henosis.work.seen";

/** Whether this person keeps the panel open beside the stream. */
export function readWorkOpen(userId: string): boolean {
  try {
    return localStorage.getItem(`${OPEN_KEY}.${userId}`) === "1";
  } catch {
    return false;
  }
}

export function writeWorkOpen(userId: string, open: boolean): void {
  try {
    if (open) localStorage.setItem(`${OPEN_KEY}.${userId}`, "1");
    else localStorage.removeItem(`${OPEN_KEY}.${userId}`);
  } catch {
    // private mode: the choice holds for this page
  }
}

type Seen = Record<string, string>;
const seenListeners = new Set<() => void>();
const seenCache = new Map<string, Seen>();

const seenKey = (userId: string, sessionId: string) => `${SEEN_KEY}.${userId}.${sessionId}`;
const fileKey = (branch: string, path: string) => `${branch}:${path}`;

function readSeen(userId: string, sessionId: string): Seen {
  const key = seenKey(userId, sessionId);
  const held = seenCache.get(key);
  if (held) return held;
  let out: Seen = {};
  try {
    const raw = localStorage.getItem(key);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    if (v && typeof v === "object") out = v as Seen;
  } catch {
    // unreadable: nothing is remembered as read
  }
  seenCache.set(key, out);
  return out;
}

/** The version of each file this person last read in a session (branch and path -> hash). */
export function useSeen(userId: string, sessionId: string) {
  const seen = useSyncExternalStore(
    (fn) => {
      seenListeners.add(fn);
      return () => seenListeners.delete(fn);
    },
    () => readSeen(userId, sessionId),
    () => readSeen(userId, sessionId),
  );
  return {
    /** The hash last read, or undefined when the person has not opened the file here. */
    of: (branch: string, path: string): string | undefined => seen[fileKey(branch, path)],
  };
}

/** This person has read `path` on `branch` as it stands at `hash`. */
export function markSeen(
  userId: string,
  sessionId: string,
  branch: string,
  path: string,
  hash: string,
): void {
  const key = seenKey(userId, sessionId);
  const now = readSeen(userId, sessionId);
  if (now[fileKey(branch, path)] === hash) return;
  const next = { ...now, [fileKey(branch, path)]: hash };
  seenCache.set(key, next);
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // private mode: remembered for this page
  }
  for (const fn of seenListeners) fn();
}

// ---- an edit in progress ------------------------------------------------------------------------

/** The text a person is editing and the version of the file it started from. */
export interface Draft {
  text: string;
  base: string | null;
}

const drafts = new Map<string, Draft>();
const draftListeners = new Set<() => void>();

/**
 * The edit in progress for one file of one session and branch. Kept for the page's life, so
 * closing the panel or opening another file does not lose what was typed.
 */
export function useDraft(key: string): [Draft | null, (next: Draft | null) => void] {
  const draft = useSyncExternalStore(
    (fn) => {
      draftListeners.add(fn);
      return () => draftListeners.delete(fn);
    },
    () => drafts.get(key) ?? null,
    () => null,
  );
  const set = (next: Draft | null) => {
    if (next) drafts.set(key, next);
    else drafts.delete(key);
    for (const fn of draftListeners) fn();
  };
  return [draft, set];
}

/** Put text in front of the composer's cursor and focus it: a quoted passage, a resume. */
export interface ComposeDetail {
  /** Text to set before what the person types. */
  text?: string;
  /** The scope the next direction lands on (the file, for a passage). */
  scope?: string;
}
export const COMPOSE_EVENT = "henosis:compose";
export function compose(detail: ComposeDetail): void {
  dispatchEvent(new CustomEvent<ComposeDetail>(COMPOSE_EVENT, { detail }));
}
