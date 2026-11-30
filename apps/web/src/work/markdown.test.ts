import { describe, expect, it } from "vitest";
import {
  type Block,
  type Inline,
  parseInline,
  parseMarkdown,
  plainText,
  safeHref,
  slugOf,
  titleOf,
  touches,
} from "./markdown.js";

/** A compact reading of a block tree: kind, line span, and the words inside. */
function shape(blocks: readonly Block[]): unknown[] {
  return blocks.map((b) => {
    const at = `${b.from}-${b.to}`;
    switch (b.t) {
      case "heading":
        return [`h${b.level}`, at, plainText(b.c)];
      case "para":
        return ["p", at, plainText(b.c)];
      case "code":
        return ["code", at, b.lang, b.text];
      case "rule":
        return ["hr", at];
      case "quote":
        return ["quote", at, shape(b.blocks)];
      case "list":
        return [
          b.ordered ? `ol${b.start}` : "ul",
          at,
          b.items.map((i) => [`${i.from}-${i.to}`, i.task, shape(i.blocks)]),
        ];
      case "table":
        return [
          "table",
          at,
          b.head.map(plainText),
          b.align,
          b.rows.map((r) => [`${r.from}-${r.to}`, r.cells.map(plainText)]),
        ];
      default:
        return [];
    }
  });
}

/** Every link address an inline tree would put in an href. */
function hrefs(nodes: readonly Inline[]): string[] {
  return nodes.flatMap((n) => {
    if (n.t === "link")
      return [
        n.href ? (n.href.kind === "web" ? n.href.url : `file:${n.href.path}`) : "(dropped)",
        ...hrefs(n.c),
      ];
    return "c" in n ? hrefs(n.c) : [];
  });
}

describe("parseMarkdown: blocks with the lines they came from", () => {
  it("reads headings, paragraphs, lists, a table, a code block and a rule", () => {
    const src = [
      "# Onboarding guide", // 1
      "", // 2
      "A draft for the team.", // 3
      "It runs to two lines.", // 4
      "", // 5
      "## First day", // 6
      "", // 7
      "1. Ask for access.", // 8
      "2. Read the brief", // 9
      "   and the handoff.", // 10
      "", // 11
      "- Pair with the driver.", // 12
      "- [x] Rate one plan.", // 13
      "- [ ] Take the baton.", // 14
      "", // 15
      "| Step | Who |", // 16
      "| :--- | ---: |", // 17
      "| Plan | The agent |", // 18
      "| Rate | The team |", // 19
      "", // 20
      "```text", // 21
      "[ ] access granted", // 22
      "# not a heading", // 23
      "```", // 24
      "", // 25
      "---", // 26
    ].join("\n");
    expect(shape(parseMarkdown(src))).toEqual([
      ["h1", "1-1", "Onboarding guide"],
      ["p", "3-4", "A draft for the team. It runs to two lines."],
      ["h2", "6-6", "First day"],
      [
        "ol1",
        "8-10",
        [
          ["8-8", null, [["p", "8-8", "Ask for access."]]],
          ["9-10", null, [["p", "9-10", "Read the brief and the handoff."]]],
        ],
      ],
      [
        "ul",
        "12-14",
        [
          ["12-12", null, [["p", "12-12", "Pair with the driver."]]],
          ["13-13", true, [["p", "13-13", "Rate one plan."]]],
          ["14-14", false, [["p", "14-14", "Take the baton."]]],
        ],
      ],
      [
        "table",
        "16-19",
        ["Step", "Who"],
        ["left", "right"],
        [
          ["18-18", ["Plan", "The agent"]],
          ["19-19", ["Rate", "The team"]],
        ],
      ],
      ["code", "21-24", "text", "[ ] access granted\n# not a heading"],
      ["hr", "26-26"],
    ]);
  });

  it("nests lists and quotes and keeps their lines", () => {
    const src = [
      "- one",
      "  - inner a",
      "  - inner b",
      "- two",
      "",
      "> quoted",
      "> still",
      "lazy",
    ].join("\n");
    expect(shape(parseMarkdown(src))).toEqual([
      [
        "ul",
        "1-4",
        [
          [
            "1-3",
            null,
            [
              ["p", "1-1", "one"],
              [
                "ul",
                "2-3",
                [
                  ["2-2", null, [["p", "2-2", "inner a"]]],
                  ["3-3", null, [["p", "3-3", "inner b"]]],
                ],
              ],
            ],
          ],
          ["4-4", null, [["p", "4-4", "two"]]],
        ],
      ],
      ["quote", "6-8", [["p", "6-8", "quoted still lazy"]]],
    ]);
  });

  it("ends a code block at the end of the file when the fence is never closed", () => {
    expect(shape(parseMarkdown("```js\nconst a = 1;"))).toEqual([
      ["code", "1-2", "js", "const a = 1;"],
    ]);
  });

  it("reads a line with a pipe that is not a table as a paragraph", () => {
    expect(shape(parseMarkdown("a | b\nplain"))).toEqual([["p", "1-2", "a | b plain"]]);
    expect(shape(parseMarkdown("a | b\n---"))).toEqual([
      ["p", "1-1", "a | b"],
      ["hr", "2-2"],
    ]);
  });

  it("keeps a pipe inside code or behind a backslash in its cell", () => {
    const [t] = parseMarkdown("| a | b |\n| - | - |\n| `x|y` | 1 \\| 2 |");
    expect(t?.t === "table" && t.rows[0]?.cells.map(plainText)).toEqual(["x|y", "1 | 2"]);
  });

  it("does not lose a line of a long document: every line said is in some block", () => {
    const src = Array.from({ length: 40 }, (_, i) =>
      i % 5 === 0 ? `## Part ${i}` : i % 5 === 4 ? "" : `Line ${i} of the text.`,
    ).join("\n");
    const covered = new Set<number>();
    for (const b of parseMarkdown(src)) for (let l = b.from; l <= b.to; l++) covered.add(l);
    src.split("\n").forEach((line, i) => {
      if (line.trim()) expect(covered.has(i + 1), `line ${i + 1}`).toBe(true);
    });
  });
});

describe("parseInline", () => {
  it("reads emphasis, strong, code, strikethrough and a hard break", () => {
    expect(parseInline("a *b* **c** `d*e` ~~f~~ g  \nh")).toEqual([
      { t: "text", v: "a " },
      { t: "em", c: [{ t: "text", v: "b" }] },
      { t: "text", v: " " },
      { t: "strong", c: [{ t: "text", v: "c" }] },
      { t: "text", v: " " },
      { t: "code", v: "d*e" },
      { t: "text", v: " " },
      { t: "del", c: [{ t: "text", v: "f" }] },
      { t: "text", v: " g" },
      { t: "br" },
      { t: "text", v: "h" },
    ]);
  });

  it("leaves names with underscores and stray marks as the text they are", () => {
    expect(plainText(parseInline("docs/onboarding_guide_v2.md and 2 * 3 * 4"))).toBe(
      "docs/onboarding_guide_v2.md and 2 * 3 * 4",
    );
    expect(parseInline("snake_case_name")).toEqual([{ t: "text", v: "snake_case_name" }]);
    expect(parseInline("\\*not emphasis\\*")).toEqual([{ t: "text", v: "*not emphasis*" }]);
  });

  it("reads links, autolinks and bare addresses", () => {
    const nodes = parseInline(
      "See [the plan](PLAN.md), <https://example.com/a>, and https://example.com/b.",
      "docs/guide.md",
    );
    expect(hrefs(nodes)).toEqual([
      "file:docs/PLAN.md",
      "https://example.com/a",
      "https://example.com/b",
    ]);
    // The full stop after a bare address is the sentence's.
    expect(plainText(nodes).endsWith("https://example.com/b.")).toBe(true);
  });

  it("never loads an image: it reads as its alt text", () => {
    expect(parseInline("![a chart](https://example.com/x.png)")).toEqual([
      { t: "image", alt: "a chart" },
    ]);
  });
});

describe("a document cannot bring markup or a script", () => {
  it("keeps raw HTML as text, in a paragraph and inline", () => {
    const src = '<script>alert(1)</script>\n\n<img src=x onerror="alert(2)"> and <b>bold</b>';
    const blocks = parseMarkdown(src);
    expect(shape(blocks)).toEqual([
      ["p", "1-1", "<script>alert(1)</script>"],
      ["p", "3-3", '<img src=x onerror="alert(2)"> and <b>bold</b>'],
    ]);
    // Nothing in the tree is anything but text: the view makes elements from the tree alone.
    const kinds = new Set<string>();
    const walk = (nodes: readonly Inline[]) => {
      for (const n of nodes) {
        kinds.add(n.t);
        if ("c" in n) walk(n.c);
      }
    };
    for (const b of blocks) if (b.t === "para") walk(b.c);
    expect([...kinds]).toEqual(["text"]);
  });

  it("drops every address that is not http, https, mailto or a workspace path", () => {
    const bad = [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      " javascript:alert(1)",
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "\u0001javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.com/x",
      "//example.com/x",
      "../../outside.md",
      "",
    ];
    for (const url of bad) expect(safeHref(url, "docs/guide.md"), JSON.stringify(url)).toBeNull();
    for (const url of bad)
      expect(hrefs(parseInline(`[x](${url.replace(/\s/g, "")})`, "docs/guide.md"))).not.toContain(
        url,
      );
    expect(hrefs(parseInline("[x](javascript:alert(1))"))).toEqual(["(dropped)"]);
    expect(hrefs(parseInline("<javascript:alert(1)>"))).toEqual([]);
  });

  it("keeps a web address and resolves a path against the document's own", () => {
    expect(safeHref("https://example.com/a?b=1#c")).toEqual({
      kind: "web",
      url: "https://example.com/a?b=1#c",
    });
    expect(safeHref("mailto:lee@example.com")).toEqual({
      kind: "web",
      url: "mailto:lee@example.com",
    });
    expect(safeHref("../PLAN.md#steps", "docs/guide.md")).toEqual({
      kind: "file",
      path: "PLAN.md",
      hash: "steps",
    });
    expect(safeHref("other.md", "docs/guide.md")).toEqual({
      kind: "file",
      path: "docs/other.md",
      hash: "",
    });
    expect(safeHref("/src/app.mjs", "docs/guide.md")).toEqual({
      kind: "file",
      path: "src/app.mjs",
      hash: "",
    });
    expect(safeHref("#first-day", "docs/guide.md")).toEqual({
      kind: "file",
      path: "docs/guide.md",
      hash: "first-day",
    });
  });
});

describe("the small helpers", () => {
  it("names a heading's anchor and a document's title", () => {
    expect(slugOf("First day: what to do!")).toBe("first-day-what-to-do");
    expect(titleOf(parseMarkdown("Intro.\n\n# The *real* title\n"))).toBe("The real title");
    expect(titleOf(parseMarkdown("No heading here."))).toBeNull();
  });

  it("says whether a block holds a line the reader has not seen", () => {
    const added = new Set([4, 9]);
    expect(touches({ from: 3, to: 5 }, added)).toBe(true);
    expect(touches({ from: 5, to: 8 }, added)).toBe(false);
    expect(touches({ from: 9, to: 9 }, added)).toBe(true);
    expect(touches({ from: 1, to: 99 }, null)).toBe(false);
  });
});
