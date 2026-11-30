import { describe, expect, it } from "vitest";
import {
  PREVIEW_CSP,
  PREVIEW_SANDBOX,
  previewDocument,
  previewNeeds,
  resolveRelative,
} from "./preview.js";

const files: Record<string, string> = {
  "site/index.html": [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    "    <title>Launch</title>",
    '    <link rel="stylesheet" href="style.css" />',
    '    <link rel="icon" href="favicon.ico" />',
    "  </head>",
    "  <body>",
    "    <h1>Launch</h1>",
    '    <script src="./app.js"></script>',
    "  </body>",
    "</html>",
  ].join("\n"),
  "site/style.css": "h1 { color: navy; }",
  "site/app.js": 'document.title = "ran";',
};
const read = (path: string) => files[path] ?? null;

describe("the preview's sandbox", () => {
  it("lets scripts run and allows nothing else", () => {
    expect(PREVIEW_SANDBOX).toBe("allow-scripts");
    // No same origin (the frame cannot read the app, its cookies or its storage), no forms,
    // no popups, no navigation of the page around it, no downloads.
    for (const token of [
      "allow-same-origin",
      "allow-forms",
      "allow-popups",
      "allow-top-navigation",
      "allow-downloads",
      "allow-modals",
    ])
      expect(PREVIEW_SANDBOX).not.toContain(token);
  });

  it("refuses every request: nothing but inline code and data: draws", () => {
    expect(PREVIEW_CSP).toContain("default-src 'none'");
    expect(PREVIEW_CSP).not.toMatch(/https?:|\*|'self'|blob:/);
    // No connect-src, frame-src or object-src of its own: they fall back to default-src 'none'.
    expect(PREVIEW_CSP).not.toMatch(/connect-src|frame-src|object-src|worker-src/);
    expect(PREVIEW_CSP).toContain("form-action 'none'");
    expect(PREVIEW_CSP).toContain("base-uri 'none'");
  });
});

describe("previewDocument", () => {
  it("sets the workspace's stylesheets and scripts inline and names nothing on the network", () => {
    const r = previewDocument("site/index.html", files["site/index.html"] ?? "", read);
    expect(r.inlined).toEqual(["site/style.css", "site/app.js"]);
    expect(r.missing).toEqual([]);
    expect(r.srcdoc).toContain("h1 { color: navy; }");
    expect(r.srcdoc).toContain('document.title = "ran";');
    expect(r.srcdoc).not.toMatch(/<link[^>]+stylesheet/);
    expect(r.srcdoc).not.toMatch(/<script[^>]+src=/);
    // A link that is not a stylesheet is left as the page wrote it; the policy refuses the load.
    expect(r.srcdoc).toContain('href="favicon.ico"');
  });

  it("puts the policy first, ahead of anything the page brings", () => {
    const r = previewDocument("site/index.html", files["site/index.html"] ?? "", read);
    const policy = r.srcdoc.indexOf("Content-Security-Policy");
    expect(r.srcdoc.startsWith("<!doctype html><meta http-equiv")).toBe(true);
    expect(policy).toBeLessThan(r.srcdoc.indexOf("<html"));
    expect(policy).toBeLessThan(r.srcdoc.indexOf("<style"));
    expect(r.srcdoc.indexOf(PREVIEW_CSP)).toBeGreaterThan(0);
    // A page with no doctype, no html and a script as its first tag is still under it.
    const bare = previewDocument("p.html", "<script>fetch('/api/me')</script><p>hi</p>", read);
    expect(bare.srcdoc.indexOf("Content-Security-Policy")).toBeLessThan(
      bare.srcdoc.indexOf("fetch("),
    );
  });

  it("names what it did not load: a file the workspace lacks, and anything from the network", () => {
    const html = [
      '<link rel="stylesheet" href="missing.css">',
      '<link rel="stylesheet" href="https://cdn.example.com/x.css">',
      '<script src="//cdn.example.com/x.js"></script>',
      '<script src="../outside.js"></script>',
      '<img src="https://example.com/pixel.png">',
    ].join("\n");
    const r = previewDocument("site/index.html", html, read);
    expect(r.inlined).toEqual([]);
    expect(r.missing).toEqual([
      "missing.css",
      "https://cdn.example.com/x.css",
      "//cdn.example.com/x.js",
      "../outside.js",
      "https://example.com/pixel.png",
    ]);
    // What was not loaded is not left behind as a tag that would try.
    expect(r.srcdoc).not.toContain("cdn.example.com/x.css");
    expect(r.srcdoc).not.toContain("cdn.example.com/x.js");
  });

  it("keeps an inlined file from closing its own element early", () => {
    const tricky = {
      "a.html": '<link rel="stylesheet" href="a.css"><script src="a.js"></script>',
      "a.css": "p::after { content: '</style><script>alert(1)</script>'; }",
      "a.js": "const s = '</script><script>alert(2)</script>';",
    } as Record<string, string>;
    const r = previewDocument("a.html", tricky["a.html"] ?? "", (p) => tricky[p] ?? null);
    // The stylesheet's own "</style>" does not end the style element it was set in, so the
    // script it names stays the text of a rule; the script's own "</script>" does not end it.
    expect(r.srcdoc.match(/<\/style>/g)).toHaveLength(1);
    expect(r.srcdoc).toContain("content: '<\\/style><script>alert(1)</script>'; }\n</style>");
    expect(r.srcdoc).toContain("const s = '<\\/script><script>alert(2)<\\/script>';\n</script>");
    expect(r.srcdoc).not.toContain("'</script><script>alert(2)");
  });

  it("lists the workspace files a page needs, so they can be read before it is drawn", () => {
    expect(previewNeeds("site/index.html", files["site/index.html"] ?? "")).toEqual([
      "site/style.css",
      "site/app.js",
    ]);
    expect(previewNeeds("index.html", '<script src="https://x.example/a.js"></script>')).toEqual(
      [],
    );
  });
});

describe("resolveRelative", () => {
  it("resolves inside the workspace and refuses what leaves it or names a scheme", () => {
    expect(resolveRelative("site/index.html", "style.css")).toBe("site/style.css");
    expect(resolveRelative("site/index.html", "./js/app.js?v=2#x")).toBe("site/js/app.js");
    expect(resolveRelative("site/pages/a.html", "../style.css")).toBe("site/style.css");
    expect(resolveRelative("site/index.html", "/shared/base.css")).toBe("shared/base.css");
    expect(resolveRelative("index.html", "../up.css")).toBeNull();
    expect(resolveRelative("index.html", "https://example.com/a.css")).toBeNull();
    expect(resolveRelative("index.html", "//example.com/a.css")).toBeNull();
    expect(resolveRelative("index.html", "data:text/css,x")).toBeNull();
    expect(resolveRelative("index.html", "")).toBeNull();
  });
});
