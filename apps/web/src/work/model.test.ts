import { Session, workHistory } from "@henosis/kernel";
import { type Actor, DEFAULT_SESSION_POLICY } from "@henosis/protocol";
import { describe, expect, it } from "vitest";
import { parseHash, paths } from "../router.js";
import {
  buildTree,
  changesIn,
  DRAWER_WIDTH,
  defaultView,
  flattenTree,
  PANEL_MAX,
  PANEL_MIN,
  STREAM_MIN,
  turnsWithChanges,
  viewsOf,
  workLayout,
} from "./model.js";

const ana: Actor = { id: "ana", kind: "human", name: "Ana" };
const agent: Actor = { id: "agent", kind: "agent", name: "Ana's agent" };

describe("workLayout: beside the stream, or a sheet over it", () => {
  /** The body's width for a window: the window less the rail (296 open, 72 folded at 1180). */
  const body = (window: number) => window - (window > 1180 ? 296 : 72);

  it("sits beside the stream at 1280 and 1024, and never squeezes the stream under its minimum", () => {
    for (const window of [1024, 1100, 1180, 1181, 1280, 1440, 1680, 1920, 2560]) {
      const l = workLayout(body(window), false, window > 1180 ? "full" : "folded");
      expect(l.mode, `at ${window}`).toBe("docked");
      if (l.mode !== "docked") continue;
      expect(body(window) - l.width).toBeGreaterThanOrEqual(STREAM_MIN);
      expect(l.width).toBeGreaterThanOrEqual(PANEL_MIN);
      expect(l.width).toBeLessThanOrEqual(PANEL_MAX);
    }
  });

  it("is a sheet where there is no room for both: 768, and every overlay and phone frame", () => {
    expect(workLayout(body(768), false, "folded")).toEqual({ mode: "sheet" });
    expect(workLayout(body(900), false, "folded")).toEqual({ mode: "sheet" });
    expect(workLayout(700, false, "overlay")).toEqual({ mode: "sheet" });
    expect(workLayout(390, false, "phone")).toEqual({ mode: "sheet" });
    // The edge itself: one pixel short of the stream's minimum plus the panel's is a sheet.
    expect(workLayout(STREAM_MIN + PANEL_MIN - 1, false, "folded")).toEqual({ mode: "sheet" });
    expect(workLayout(STREAM_MIN + PANEL_MIN, false, "folded")).toEqual({
      mode: "docked",
      width: PANEL_MIN,
    });
  });

  it("gives the drawer its width first: both fit only on a very wide window", () => {
    expect(workLayout(body(1280), true, "full").mode).toBe("sheet");
    expect(workLayout(body(1440), true, "full").mode).toBe("sheet");
    const wide = workLayout(body(1680), true, "full");
    expect(wide.mode).toBe("docked");
    if (wide.mode === "docked")
      expect(body(1680) - DRAWER_WIDTH - wide.width).toBeGreaterThanOrEqual(STREAM_MIN);
  });
});

describe("the tree", () => {
  it("puts folders before files, each level in name order", () => {
    const tree = buildTree(["src/b.mjs", "PLAN.md", "src/a.mjs", "docs/guide.md", "src/lib/x.mjs"]);
    const names = (shut: string[] = []) =>
      flattenTree(tree, new Set(shut)).map((r) => `${"  ".repeat(r.depth)}${r.node.name}`);
    expect(names()).toEqual([
      "docs",
      "  guide.md",
      "src",
      "  lib",
      "    x.mjs",
      "  a.mjs",
      "  b.mjs",
      "PLAN.md",
    ]);
    // A folder that is shut keeps its row and hides what is under it.
    expect(names(["src"])).toEqual(["docs", "  guide.md", "src", "PLAN.md"]);
  });

  it("keeps a file and a folder of one name apart", () => {
    const tree = buildTree(["a", "a/b"]);
    expect(tree.map((n) => [n.name, n.file])).toEqual([
      ["a", false],
      ["a", true],
    ]);
  });
});

describe("the changes of a span", () => {
  function history() {
    const s = Session.create("s", "Work", DEFAULT_SESSION_POLICY);
    s.join("main", ana, "owner");
    s.join("main", agent, "contributor");
    s.directive("main", "ana", { text: "Write the guide" });
    s.turnStarted("main", "agent");
    s.writeFile("main", "agent", "docs/guide.md", "one");
    s.writeFile("main", "agent", "PLAN.md", "plan");
    s.turnEnded("main", "agent", "done", "DONE");
    s.edit("main", "ana", "docs/guide.md", "one, edited");
    s.turnStarted("main", "agent");
    s.writeFile("main", "agent", "docs/guide.md", "two");
    return workHistory(s.events("main"));
  }

  it("groups by file for one turn and for the whole session", () => {
    const h = history();
    expect(turnsWithChanges(h)).toEqual([
      { turn: 1, files: 2 },
      { turn: 2, files: 1 },
    ]);
    const all = changesIn(h, null);
    // By path, in plain character order (capitals first), the same on every machine.
    expect(all.map((g) => [g.net.path, g.changes.length])).toEqual([
      ["PLAN.md", 1],
      ["docs/guide.md", 3],
    ]);
    // The whole session's change to a file runs from before its first write to after its last.
    const guide = all.find((g) => g.net.path === "docs/guide.md");
    expect(guide?.net.before).toBeNull();
    expect(guide?.net.after).toBe(h.at(-1)?.after);
    // Turn 1 holds the agent's write and Ana's edit after it; turn 2 the agent's rewrite alone.
    const first = changesIn(h, 1).find((g) => g.net.path === "docs/guide.md");
    expect(first?.changes.map((c) => c.by.id)).toEqual(["agent", "ana"]);
    const second = changesIn(h, 2);
    expect(second).toHaveLength(1);
    expect(second[0]?.net.before).toBe(first?.net.after);
  });
});

describe("how a file opens, and the link that opens it", () => {
  it("reads a document, previews a page and shows the source of the rest", () => {
    expect([defaultView("docs/guide.md"), viewsOf("docs/guide.md")]).toEqual([
      "document",
      ["document", "source"],
    ]);
    expect([defaultView("site/index.html"), viewsOf("site/index.html")]).toEqual([
      "preview",
      ["preview", "source"],
    ]);
    expect([defaultView("src/app.mjs"), viewsOf("src/app.mjs")]).toEqual(["source", ["source"]]);
  });

  it("round-trips the stable link to a file in its session", () => {
    const href = paths.work("billing", "pdf-layout", { file: "docs/the guide.md" });
    expect(href).toBe("#/p/billing/s/pdf-layout?file=docs%2Fthe+guide.md");
    expect(parseHash(href)).toEqual({
      name: "session",
      projectId: "billing",
      sessionId: "pdf-layout",
      title: null,
      file: "docs/the guide.md",
      view: null,
      resume: false,
    });
    expect(
      parseHash(paths.work("p", "s", { file: "a.md", view: "changes", resume: true })),
    ).toMatchObject({ file: "a.md", view: "changes", resume: true });
    // A session's own link is untouched: no file, no view, no resume.
    expect(paths.work("p", "s")).toBe(paths.session("p", "s"));
    expect(parseHash(paths.session("p", "s", "A title"))).toMatchObject({
      title: "A title",
      file: null,
      view: null,
      resume: false,
    });
  });
});
