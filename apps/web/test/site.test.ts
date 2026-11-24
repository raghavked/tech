import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.js";
import { contrast } from "../src/look.js";

/**
 * The landing page (site/index.html) is one self-contained file, so nothing compiles it and
 * nothing would notice it drifting from the product. This holds it to the product: its tokens
 * are the design's in both themes, its theme choice is the app's, every link lands somewhere
 * that fulfils its label, its figures use the product's words, and a shared link has a card.
 */
const here = import.meta.dirname ?? __dirname;
const root = join(here, "..", "..", "..");
const page = readFileSync(join(root, "site", "index.html"), "utf8");
const design = readFileSync(join(root, "design", "tokens.css"), "utf8");
const REPO = "https://github.com/raghavked/tech";

/** The body of the first rule whose selector ends at `marker`, braces matched. */
function blockAt(sheet: string, marker: string): string {
  const at = sheet.indexOf(marker);
  if (at < 0) throw new Error(`${marker} not found`);
  const open = at + marker.length - 1;
  let depth = 0;
  for (let i = open; i < sheet.length; i++) {
    if (sheet[i] === "{") depth++;
    else if (sheet[i] === "}" && --depth === 0) return sheet.slice(open + 1, i);
  }
  throw new Error(`${marker} never closes`);
}

/** Every custom property a block declares, comments dropped and whitespace settled. */
function tokensOf(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of block
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .matchAll(/(--[a-z0-9-]+)\s*:\s*([^;{}]+);/g))
    out.set(m[1] ?? "", (m[2] ?? "").trim().replace(/\s+/g, " "));
  return out;
}

/** The page borrows the system's fonts where the app loads its own; everything else is the design's. */
const FONTS = new Set(["--font", "--serif", "--mono"]);

/** A value with every var() written out from the first map that has it. */
function resolved(value: string, maps: Map<string, string>[], depth = 0): string {
  return value.replace(/var\((--[a-z0-9-]+)\)/g, (whole, name: string) => {
    if (FONTS.has(name) || depth > 8) return whole;
    for (const m of maps) {
      const v = m.get(name);
      if (v !== undefined) return resolved(v, maps, depth + 1);
    }
    return whole;
  });
}

const LIGHT = ":root {";
const DARK_SYSTEM = ':root:not([data-theme="light"]) {';
const DARK_CHOSEN = ':root[data-theme="dark"] {';
const pageLight = tokensOf(blockAt(page, LIGHT));
const pageDark = tokensOf(blockAt(page, DARK_CHOSEN));
const designLight = tokensOf(blockAt(design, LIGHT));
const designDark = tokensOf(blockAt(design, DARK_CHOSEN));

type Rgb = [number, number, number];
const rgbOf = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const hexOf = (c: Rgb): string =>
  `#${c.map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
/** `share` of a over b, as color-mix(in srgb, a share, b) and as a wash of that alpha paint it. */
const mix = (a: string, b: string, share: number): string => {
  const [x, y] = [rgbOf(a), rgbOf(b)];
  return hexOf(x.map((n, i) => n * share + (y[i] ?? 0) * (1 - share)) as Rgb);
};
/** An rgba() token laid over a solid ground. */
function over(wash: string, ground: string): string {
  const m = /rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/.exec(wash);
  if (!m) throw new Error(`${wash} is not an rgba()`);
  return mix(hexOf([Number(m[1]), Number(m[2]), Number(m[3])]), ground, Number(m[4]));
}
const dark = (name: string): string => {
  const v = pageDark.get(name);
  if (!v) throw new Error(`${name} is not in the page's dark block`);
  return v;
};

describe("the landing page's tokens", () => {
  it("are the design's by day, each var() written out", () => {
    const off: string[] = [];
    for (const [name, value] of pageLight) {
      if (FONTS.has(name)) continue;
      const theirs = designLight.get(name);
      if (theirs === undefined) {
        off.push(`${name} is not a design token`);
        continue;
      }
      const a = resolved(value, [pageLight]).toLowerCase();
      const b = resolved(theirs, [designLight]).toLowerCase();
      if (a !== b) off.push(`${name}: page ${a}, design ${b}`);
    }
    expect(off).toEqual([]);
  });

  it("are the app's night, so the page and the app are one dark", () => {
    const off: string[] = [];
    for (const [name, value] of pageDark) {
      const theirs = designDark.get(name);
      if (theirs === undefined) {
        off.push(`${name} is not in the design's dark block`);
        continue;
      }
      const a = resolved(value, [pageDark, pageLight]).toLowerCase();
      const b = resolved(theirs, [designDark, designLight]).toLowerCase();
      if (a !== b) off.push(`${name}: page ${a}, design ${b}`);
    }
    expect(off).toEqual([]);
    expect(dark("--canvas")).toBe("#121826");
    expect(dark("--surface")).toBe("#1A2131");
    expect(dark("--rail")).toBe("#0C1019");
  });

  it("write the dark block twice, byte for byte: the system's choice and the toggle's", () => {
    expect(blockAt(page, DARK_SYSTEM).trim()).toBe(blockAt(page, DARK_CHOSEN).trim());
  });

  it("remember the theme under the app's key, so a choice made on the page holds in the app", () => {
    const theme = readFileSync(join(root, "apps", "web", "src", "theme.ts"), "utf8");
    const appKey = /const KEY = "([^"]+)"/.exec(theme)?.[1];
    const pageKey = /key = "([^"]+)"/.exec(page)?.[1];
    expect(appKey).toBeTruthy();
    expect(pageKey).toBe(appKey);
  });
});

describe("the landing page's risk words at night", () => {
  it("gives exec a ground of its own: ink over the card, never navy on navy", () => {
    const rule = /\.pill\.risk\.exec\s*\{([^}]*)\}/.exec(page)?.[1] ?? "";
    expect(rule).toContain("color-mix(in srgb, var(--ink) 10%, transparent)");
    const ground = mix(dark("--ink"), dark("--surface"), 0.1);
    expect(contrast(ground, dark("--surface"))).toBeGreaterThan(1.2);
  });

  it("lifts irreversible to 4.5 : 1 on its own wash, on a card and on the command line", () => {
    const rule = /\[data-theme="dark"\] \.pill\.risk\.irreversible\s*\{([^}]*)\}/.exec(page)?.[1];
    expect(rule).toContain("color-mix(in srgb, var(--danger-ink) 60%, var(--ink))");
    const word = mix(dark("--danger-ink"), dark("--ink"), 0.6);
    for (const ground of [dark("--surface"), dark("--surface-2")])
      expect(contrast(word, over(dark("--danger-soft"), ground))).toBeGreaterThanOrEqual(4.5);
  });
});

/** Every `<a …>` of the page: its href and what stands between its tags. */
const anchors = [...page.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
  href: /href="([^"]*)"/.exec(m[1] ?? "")?.[1] ?? "",
  text: (m[2] ?? "")
    .replace(/<svg[\s\S]*?<\/svg>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim(),
}));
const hrefOf = (text: string): string | undefined => anchors.find((a) => a.text === text)?.href;
const figures = [...page.matchAll(/<figure\b[\s\S]*?<\/figure>/g)].map((m) => m[0]);

describe("the landing page's links", () => {
  it("has no placeholder: every link in the page lands on something that is there", () => {
    expect(page).not.toContain("#github");
    expect(page).not.toContain("link to come");
    for (const a of anchors) {
      if (a.href.startsWith("#")) expect(page).toContain(`id="${a.href.slice(1)}"`);
      else expect(a.href.startsWith(REPO) || a.href === "/app/").toBe(true);
    }
  });

  it("sends each edition's button where its label says", () => {
    expect(hrefOf("GitHub")).toBe(REPO);
    expect(anchors.filter((a) => a.text === "GitHub")).toHaveLength(2);
    expect(hrefOf("Run it on one server")).toBe(`${REPO}#quickstart-five-minutes-no-network`);
    expect(hrefOf("Talk to us")).toMatch(new RegExp(`^${REPO}/issues/new`));
    expect(hrefOf("Read the editions")).toBe(`${REPO}/blob/HEAD/docs/18_editions.md`);
    expect(hrefOf("Thesis")).toBe(`${REPO}/blob/HEAD/docs/00_thesis_one_pager.md`);
    expect(hrefOf("Convene one from any group →")).toBe("/app/");
    // The quickstart the Starter button names is a heading of the README.
    expect(readFileSync(join(root, "README.md"), "utf8")).toContain(
      "## Quickstart (five minutes, no network)",
    );
    for (const doc of ["18_editions.md", "00_thesis_one_pager.md"])
      expect(existsSync(join(root, "docs", doc))).toBe(true);
  });

  it("draws a figure's controls as pictures: nothing in a figure is a link but the way into the app", () => {
    expect(figures.length).toBeGreaterThan(4);
    for (const figure of figures) {
      expect(figure).not.toContain("<button");
      for (const m of figure.matchAll(/<a\b[^>]*href="([^"]*)"/g)) expect(m[1]).toBe("/app/");
    }
  });
});

describe("the landing page's figures and claims", () => {
  const gate = figures.find((f) => f.includes('aria-label="A release gate"')) ?? "";
  const plan = figures.find((f) => f.includes('aria-label="The approved plan"')) ?? "";
  const text = (html: string) =>
    html
      .replace(/<svg[\s\S]*?<\/svg>/g, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ");

  it("rates on the dial with the product's words, never on stars", () => {
    expect(page).not.toMatch(/[★☆]/);
    expect(gate).toContain("dial-glyph");
    expect(plan).toContain("dial-glyph");
    expect(text(gate)).toContain(copy.approval.progress(1, 2, 4));
    expect(text(gate)).toContain(`${copy.approval.approveWithLead} 4`);
    expect(text(gate)).toContain(copy.approval.deny);
    expect(text(gate)).not.toContain("revision");
    expect(text(plan)).toContain(copy.plan.progress(2, 2, 4.5, "approved"));
    expect(text(plan)).toContain(copy.plan.needs(2, 3));
    expect(text(plan)).toContain(`4 of 5 ${copy.rating.word(4)}`);
    expect(text(plan)).toContain(`5 of 5 ${copy.rating.word(5)}`);
  });

  it("gates the step the plan card calls step 4", () => {
    expect(text(plan)).toMatch(/4\s*Migrate stored invoices/);
    expect(text(gate)).toContain("Release gate · step 4 of 4");
    expect(text(gate)).toContain("migrate stored invoices");
  });

  it("draws the council as the table over its rounds", () => {
    const council = figures.find((f) => f.includes('aria-label="A council on proration"')) ?? "";
    expect(council).toMatch(
      /<svg class="ctable"[^>]*role="img"[^>]*aria-label="The council as a table\./,
    );
    expect(council.indexOf("ctable")).toBeLessThan(council.indexOf('class="rounds"'));
  });

  it("says one thing about the licence, and only what is built about each edition", () => {
    const footer = text(/<footer>[\s\S]*<\/footer>/.exec(page)?.[0] ?? "");
    expect(footer).toContain("Licence not yet chosen; all rights reserved.");
    expect(footer).not.toMatch(/\bopen\b/i);
    const team = text(/<div class="card edition team">[\s\S]*?<\/dl>/.exec(page)?.[0] ?? "");
    expect(team).toContain("Per project today; per team with project overrides, owed");
    expect(team).toContain("the audit view, owed");
    expect(team).toContain("the mobile shell, not yet in the stores");
    const enterprise = text(
      /<div class="card edition enterprise">[\s\S]*?<\/dl>/.exec(page)?.[0] ?? "",
    );
    expect(enterprise).not.toMatch(/PR adapter|pull request/);
    expect(text(page)).not.toContain("Policy per project, team or org");
  });
});

/** Width and height of a PNG, from its IHDR. */
function pngSize(file: string): [number, number] {
  const b = readFileSync(file);
  expect(b.subarray(1, 4).toString("latin1")).toBe("PNG");
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

describe("the landing page's head", () => {
  const head = /<head>[\s\S]*<\/head>/.exec(page)?.[0] ?? "";
  const meta = (key: string): string | undefined =>
    new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`).exec(head)?.[1];

  it("gives a shared link its card", () => {
    expect(meta("og:title")).toBe("Henosis · One team, people and agents");
    expect(meta("og:description")).toBeTruthy();
    expect(meta("og:type")).toBe("website");
    expect(meta("og:url")).toBe("/");
    expect(meta("og:image")).toBe("/og.png");
    expect(meta("twitter:card")).toBe("summary_large_image");
    expect(meta("theme-color")).toBe(pageLight.get("--blues"));
    expect(head).toContain('<link rel="canonical" href="/">');
    expect(head).toContain('<link rel="apple-touch-icon" href="apple-touch-icon.png">');
    expect(pngSize(join(root, "site", "og.png"))).toEqual([1200, 630]);
    expect(pngSize(join(root, "site", "apple-touch-icon.png"))).toEqual([180, 180]);
  });

  it("is given the deployment's origin by the hosted build, which leaves the card's source behind", () => {
    const build = readFileSync(join(root, "scripts", "vercel-build.sh"), "utf8");
    for (const written of [
      '<link rel="canonical" href="/">',
      '<meta property="og:url" content="/">',
      '<meta property="og:image" content="/og.png">',
    ]) {
      expect(head).toContain(written);
      expect(build).toContain(written);
    }
    expect(build).toContain("site/og.html");
  });
});
