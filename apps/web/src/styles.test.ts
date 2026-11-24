import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contrast } from "./look.js";

/**
 * The stylesheets as a whole: no block of rules is carried twice (a merge once left the whole
 * phone section in styles.css two times over, so a fix to one copy was silently undone by the
 * other), and the inks access.css sets read on the grounds they are set on.
 */
const here = import.meta.dirname ?? __dirname;
const sheets = [
  "styles.css",
  ...readdirSync(join(here, "styles")).map((name) => join("styles", name)),
];
const read = (name: string) => readFileSync(join(here, name), "utf8");

/** The top-level blocks of a sheet (a rule, or an at-rule with everything inside it), comments dropped. */
function blocks(css: string): string[] {
  const out: string[] = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        out.push(
          text
            .slice(from, i + 1)
            .replace(/\s+/g, " ")
            .trim(),
        );
        from = i + 1;
      }
    }
  }
  return out;
}

describe("the stylesheets", () => {
  it("carry no block of rules twice", () => {
    for (const name of sheets) {
      const seen = new Map<string, number>();
      for (const b of blocks(read(name))) seen.set(b, (seen.get(b) ?? 0) + 1);
      // A short rule said twice is a slip; a media block or a long rule said twice is a merge
      // that kept both sides, which is what this guards.
      const twice = [...seen]
        .filter(([b, n]) => n > 1 && b.length > 240)
        .map(([b]) => b.slice(0, 80));
      expect(`${name}: ${JSON.stringify(twice)}`).toBe(`${name}: []`);
    }
    expect(read("styles.css").match(/L3 · the phone/g)).toHaveLength(1);
  });

  it("set the faint ink, the rail's hints and the notes on the gradient at 4.5 : 1 or more", () => {
    const access = read(join("styles", "access.css"));
    const light = /:root \{[^}]*--ink-3:\s*(#[0-9a-f]{6})/i.exec(access)?.[1] ?? "";
    const dark =
      /:root\[data-theme="dark"\] \{[^}]*--ink-3:\s*(#[0-9a-f]{6})/i.exec(access)?.[1] ?? "";
    // Light: on a raised surface, a pressed surface, and the apricot wash at its strongest.
    for (const ground of ["#F4EEE5", "#ECE3D6", "#F2E5D7"])
      expect(contrast(light, ground)).toBeGreaterThanOrEqual(4.5);
    // Dark: on the canvas and all three surfaces.
    for (const ground of ["#121826", "#1A2131", "#222A3C", "#2A3244"])
      expect(contrast(dark, ground)).toBeGreaterThanOrEqual(4.5);
    // The same value in the two places the dark theme is declared.
    expect(access.match(new RegExp(`--ink-3:\\s*${dark}`, "gi"))).toHaveLength(2);
    // Red as text on the navy rail, on its lit row, and on both ends of the brand gradient.
    const token = (name: string) =>
      new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, "i").exec(access)?.[1] ?? "";
    expect(contrast(token("--danger-on-navy"), "#2A3244")).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token("--danger-on-navy-lit"), "#4B4C56")).toBeGreaterThanOrEqual(4.5);
    for (const ground of ["#2A3244", "#443437", "#56352D"])
      expect(contrast(token("--danger-on-gradient"), ground)).toBeGreaterThanOrEqual(4.5);
    // The light theme's danger ink on the same card was the bug: 1.6 : 1.
    expect(contrast("#8E3A30", "#443437")).toBeLessThan(2);
  });

  it("leave the ring on every button, chip and switch inside the composer and the search fields", () => {
    const access = read(join("styles", "access.css"));
    // tokens.css strips the ring from everything in there; access.css gives it back to
    // whatever is not the text field itself.
    expect(read("tokens.css")).toMatch(/\.composer :focus-visible, \.search :focus-visible/);
    expect(access).toMatch(/\.composer :is\(button, a, select[^)]*\):focus-visible/);
    expect(access).toMatch(/\.search :is\(button, a\):focus-visible/);
    expect(access).toMatch(
      /\.search:has\(input:focus-visible\)\s*\{[^}]*outline: 2px solid var\(--focus-ring\)/,
    );
  });
});
