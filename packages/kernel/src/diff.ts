/**
 * A line diff for reading: what was removed and what was added between two versions of a file,
 * as unified hunks with a few lines of context. Myers' O(ND) algorithm over the lines, after the
 * common head and tail are set aside, so a small edit to a long file costs little.
 *
 * Pure, and shared: the web client draws a change with it and marks the blocks of a document
 * that changed since a person last read it; the server counts lines for a pull request.
 * A file past `DIFF_MAX_LINES` lines, or two versions more than `DIFF_MAX_EDITS` edits apart,
 * is not diffed: the result says so (`tooLarge`) and carries the two line counts instead.
 */

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
  /** The line's number in the old file (1-based); null for an added line. */
  a: number | null;
  /** The line's number in the new file (1-based); null for a removed line. */
  b: number | null;
}

export interface DiffHunk {
  aStart: number;
  aLines: number;
  bStart: number;
  bLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  /** Lines added and removed. Exact unless `tooLarge`, where they are the two files' lengths. */
  plus: number;
  minus: number;
  hunks: DiffHunk[];
  /** The versions were too long or too far apart to diff; no hunks are given. */
  tooLarge: boolean;
}

export const DIFF_MAX_LINES = 4000;
export const DIFF_MAX_EDITS = 1500;
export const DIFF_CONTEXT = 3;

/** A text as the lines a person counts: no phantom last line after a final newline, no `\r`. */
export function linesOf(text: string | null): string[] {
  if (text === null || text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

type Op = { kind: "same" | "add" | "del"; a: number; b: number };

/**
 * The edit script from `a` to `b`, or null when it would take more than `maxEdits` edits.
 * Every op carries the zero-based index it reads in `a` (same, del) and in `b` (same, add).
 */
export function diffOps(a: readonly string[], b: readonly string[], maxEdits = DIFF_MAX_EDITS) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  const mid = myers(a, b, head, n, m, maxEdits);
  if (!mid) return null;
  const ops: Op[] = [];
  for (let i = 0; i < head; i++) ops.push({ kind: "same", a: i, b: i });
  ops.push(...mid);
  for (let i = 0; i < tail; i++)
    ops.push({ kind: "same", a: a.length - tail + i, b: b.length - tail + i });
  return ops;
}

/** Myers over `a[off..off+n)` and `b[off..off+m)`; removals come before additions in a change. */
function myers(
  a: readonly string[],
  b: readonly string[],
  off: number,
  n: number,
  m: number,
  maxEdits: number,
): Op[] | null {
  if (n === 0 && m === 0) return [];
  const limit = Math.min(n + m, maxEdits);
  const size = 2 * limit + 3;
  const mid = limit + 1;
  let v = new Int32Array(size);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= limit && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v[mid + k - 1] as number) < (v[mid + k + 1] as number));
      let x = down ? (v[mid + k + 1] as number) : (v[mid + k - 1] as number) + 1;
      let y = x - k;
      while (x < n && y < m && a[off + x] === b[off + y]) {
        x++;
        y++;
      }
      v[mid + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    v = v.slice();
  }
  if (found < 0) return null;
  const back: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d] as Int32Array;
    const k = x - y;
    const down =
      k === -d || (k !== d && (prev[mid + k - 1] as number) < (prev[mid + k + 1] as number));
    const pk = down ? k + 1 : k - 1;
    const px = prev[mid + pk] as number;
    const py = px - pk;
    while (x > px && y > py) {
      x--;
      y--;
      back.push({ kind: "same", a: off + x, b: off + y });
    }
    if (down) {
      y--;
      back.push({ kind: "add", a: off + x, b: off + y });
    } else {
      x--;
      back.push({ kind: "del", a: off + x, b: off + y });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    back.push({ kind: "same", a: off + x, b: off + y });
  }
  back.reverse();
  // Within one change, what was removed reads before what replaced it.
  const out: Op[] = [];
  let i = 0;
  while (i < back.length) {
    const op = back[i] as Op;
    if (op.kind === "same") {
      out.push(op);
      i++;
      continue;
    }
    let j = i;
    while (j < back.length && (back[j] as Op).kind !== "same") j++;
    const run = back.slice(i, j);
    out.push(...run.filter((o) => o.kind === "del"), ...run.filter((o) => o.kind === "add"));
    i = j;
  }
  return out;
}

export interface LineDiffOptions {
  context?: number;
  maxLines?: number;
  maxEdits?: number;
}

/** The unified diff from `before` to `after`; null is "no file" (a new file, a deleted one). */
export function lineDiff(
  before: string | null,
  after: string | null,
  opts: LineDiffOptions = {},
): FileDiff {
  const a = linesOf(before);
  const b = linesOf(after);
  const maxLines = opts.maxLines ?? DIFF_MAX_LINES;
  const ops =
    a.length > maxLines || b.length > maxLines
      ? null
      : diffOps(a, b, opts.maxEdits ?? DIFF_MAX_EDITS);
  if (!ops) return { plus: b.length, minus: a.length, hunks: [], tooLarge: true };
  const context = Math.max(0, opts.context ?? DIFF_CONTEXT);
  const lines: DiffLine[] = ops.map((op) =>
    op.kind === "same"
      ? { kind: "same", text: a[op.a] as string, a: op.a + 1, b: op.b + 1 }
      : op.kind === "del"
        ? { kind: "del", text: a[op.a] as string, a: op.a + 1, b: null }
        : { kind: "add", text: b[op.b] as string, a: null, b: op.b + 1 },
  );
  let plus = 0;
  let minus = 0;
  for (const l of lines) {
    if (l.kind === "add") plus++;
    else if (l.kind === "del") minus++;
  }
  // Which lines a hunk keeps: every change, and `context` unchanged lines either side of one.
  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] as DiffLine).kind === "same") continue;
    const from = Math.max(0, i - context);
    const to = Math.min(lines.length - 1, i + context);
    for (let j = from; j <= to; j++) keep[j] = 1;
  }
  const hunks: DiffHunk[] = [];
  // Where each side stands just before line i: what a hunk of only additions starts after.
  let aAt = 0;
  let bAt = 0;
  let open: DiffHunk | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as DiffLine;
    if (keep[i]) {
      if (!open) {
        open = { aStart: aAt + 1, aLines: 0, bStart: bAt + 1, bLines: 0, lines: [] };
        hunks.push(open);
      }
      open.lines.push(l);
      if (l.kind !== "add") open.aLines++;
      if (l.kind !== "del") open.bLines++;
    } else open = null;
    if (l.kind !== "add") aAt++;
    if (l.kind !== "del") bAt++;
  }
  return { plus, minus, hunks, tooLarge: false };
}

/**
 * The lines of `after` (1-based) that are not in `before`: what to mark as changed in a
 * document a person last read as `before`. Null when the two are too far apart to say.
 */
export function addedLines(before: string | null, after: string | null): Set<number> | null {
  const a = linesOf(before);
  const b = linesOf(after);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return null;
  const ops = diffOps(a, b);
  if (!ops) return null;
  const out = new Set<number>();
  for (const op of ops) if (op.kind === "add") out.add(op.b + 1);
  return out;
}
