import { describe, expect, it } from "vitest";
import {
  addedLines,
  DIFF_MAX_LINES,
  type DiffHunk,
  diffOps,
  lineDiff,
  linesOf,
} from "../src/diff.js";
import { lineDelta } from "../src/workspace.js";

/** A hunk as the unified text a person reads: " same", "-removed", "+added". */
const text = (h: DiffHunk) =>
  h.lines.map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.text}`);

/** Apply an edit script to `a`: the proof that a diff says how to get from one text to the other. */
function apply(a: string[], b: string[]): string[] {
  const ops = diffOps(a, b);
  if (!ops) throw new Error("no script");
  const out: string[] = [];
  for (const op of ops) {
    if (op.kind === "same") out.push(a[op.a] as string);
    else if (op.kind === "add") out.push(b[op.b] as string);
  }
  return out;
}

describe("linesOf", () => {
  it("counts lines as a person does", () => {
    expect(linesOf(null)).toEqual([]);
    expect(linesOf("")).toEqual([]);
    expect(linesOf("a")).toEqual(["a"]);
    expect(linesOf("a\n")).toEqual(["a"]);
    expect(linesOf("a\n\nb\n")).toEqual(["a", "", "b"]);
    expect(linesOf("a\r\nb\r\n")).toEqual(["a", "b"]);
  });
});

describe("lineDiff", () => {
  it("says nothing changed between a text and itself", () => {
    const d = lineDiff("a\nb\nc", "a\nb\nc");
    expect(d).toEqual({ plus: 0, minus: 0, hunks: [], tooLarge: false });
  });

  it("shows a changed line as a removal then an addition, with three lines of context", () => {
    const before = ["1", "2", "3", "4", "five", "6", "7", "8", "9", "10"].join("\n");
    const after = ["1", "2", "3", "4", "FIVE", "6", "7", "8", "9", "10"].join("\n");
    const d = lineDiff(before, after);
    expect(d.plus).toBe(1);
    expect(d.minus).toBe(1);
    expect(d.hunks).toHaveLength(1);
    const h = d.hunks[0] as DiffHunk;
    expect(text(h)).toEqual([" 2", " 3", " 4", "-five", "+FIVE", " 6", " 7", " 8"]);
    expect([h.aStart, h.aLines, h.bStart, h.bLines]).toEqual([2, 7, 2, 7]);
    // Line numbers on both sides: the removed line has none in the new file, the added none in the old.
    expect(h.lines.find((l) => l.kind === "del")).toMatchObject({ a: 5, b: null });
    expect(h.lines.find((l) => l.kind === "add")).toMatchObject({ a: null, b: 5 });
  });

  it("keeps two far-apart changes in two hunks and near ones in one", () => {
    const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const far = [...base];
    far[1] = "changed 2";
    far[25] = "changed 26";
    expect(lineDiff(base.join("\n"), far.join("\n")).hunks).toHaveLength(2);
    const near = [...base];
    near[1] = "changed 2";
    near[5] = "changed 6";
    expect(lineDiff(base.join("\n"), near.join("\n")).hunks).toHaveLength(1);
  });

  it("reads a new file as all additions and a deleted one as all removals", () => {
    const made = lineDiff(null, "a\nb\n");
    expect(made.plus).toBe(2);
    expect(made.minus).toBe(0);
    expect(text(made.hunks[0] as DiffHunk)).toEqual(["+a", "+b"]);
    expect(made.hunks[0]).toMatchObject({ aStart: 1, aLines: 0, bStart: 1, bLines: 2 });
    const gone = lineDiff("a\nb", null);
    expect(gone.plus).toBe(0);
    expect(gone.minus).toBe(2);
    expect(text(gone.hunks[0] as DiffHunk)).toEqual(["-a", "-b"]);
  });

  it("handles insertions and deletions at the ends", () => {
    expect(text(lineDiff("b\nc", "a\nb\nc").hunks[0] as DiffHunk)).toEqual(["+a", " b", " c"]);
    expect(text(lineDiff("a\nb", "a\nb\nc").hunks[0] as DiffHunk)).toEqual([" a", " b", "+c"]);
    expect(text(lineDiff("a\nb\nc", "a\nb").hunks[0] as DiffHunk)).toEqual([" a", " b", "-c"]);
  });

  it("agrees with the kernel's merge on how many lines changed", () => {
    const cases: [string, string][] = [
      ["a\nb\nc", "a\nx\nc\nd"],
      ["one\ntwo\nthree\nfour", "zero\none\nthree\nfour\nfive"],
      ["x", "y"],
      ["a\na\na\nb", "a\nb\na\na"],
    ];
    for (const [a, b] of cases) {
      const d = lineDiff(a, b);
      // An LCS and Myers both find a shortest script: the same counts.
      expect({ plus: d.plus, minus: d.minus }).toEqual(lineDelta(a, b));
    }
  });

  it("gives a script that rebuilds the new text from the old, whatever the texts", () => {
    // A small deterministic generator: no clock, no Math.random.
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let round = 0; round < 60; round++) {
      const a = Array.from({ length: next() % 14 }, () => `l${next() % 5}`);
      const b = Array.from({ length: next() % 14 }, () => `l${next() % 5}`);
      expect(apply(a, b)).toEqual(b);
      const d = lineDiff(a.join("\n"), b.join("\n"));
      expect(d.plus - d.minus).toBe(b.length - a.length);
    }
  });

  it("does not diff a very large file, and says so", () => {
    const big = Array.from({ length: DIFF_MAX_LINES + 1 }, (_, i) => `${i}`).join("\n");
    const d = lineDiff(big, `${big}\nmore`);
    expect(d.tooLarge).toBe(true);
    expect(d.hunks).toEqual([]);
    expect(d.plus).toBe(DIFF_MAX_LINES + 2);
    // Two versions with nothing in common past the edit limit are refused too.
    const a = Array.from({ length: 40 }, (_, i) => `a${i}`).join("\n");
    const b = Array.from({ length: 40 }, (_, i) => `b${i}`).join("\n");
    expect(lineDiff(a, b, { maxEdits: 20 }).tooLarge).toBe(true);
    expect(lineDiff(a, b).tooLarge).toBe(false);
  });
});

describe("addedLines", () => {
  it("names the lines of the new text a reader has not seen", () => {
    expect([...(addedLines("a\nb\nc", "a\nB\nc\nd") ?? [])]).toEqual([2, 4]);
    expect([...(addedLines(null, "a\nb") ?? [])]).toEqual([1, 2]);
    expect([...(addedLines("a\nb", "a\nb") ?? [])]).toEqual([]);
  });
});
