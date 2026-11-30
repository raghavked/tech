/**
 * A small, safe Markdown reader for the Work panel's Document view.
 *
 * It parses to a tree and nothing else: the view (MarkdownView.tsx) builds React elements from the
 * tree, so no string of HTML is ever made or set. Raw HTML in a document is text and shows as
 * text. A link keeps its address only when it is http, https or mailto, or a path inside the
 * workspace; `javascript:`, `data:` and the like are dropped and the words stay. An image is
 * never loaded (the panel makes no request a document asks for): it reads as its alt text.
 *
 * Every block carries the lines of the source it came from (`from`..`to`, 1-based, inclusive).
 * That is what lets a selection in the rendered document be quoted back as exact lines of the
 * file, and what marks the blocks an edit touched.
 *
 * Covered: ATX headings, paragraphs, fenced code, block quotes, ordered and bulleted lists
 * (nested, with task boxes), pipe tables, rules; inline code, emphasis, strong, strikethrough,
 * links, autolinks and hard breaks. Not covered, and read as plain text: setext headings,
 * indented code, reference links, footnotes, HTML.
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "em"; c: Inline[] }
  | { t: "strong"; c: Inline[] }
  | { t: "del"; c: Inline[] }
  /** `href` is null when the address was not one a document may link to. */
  | { t: "link"; href: Href | null; c: Inline[] }
  | { t: "image"; alt: string }
  | { t: "br" };

/** Where a link leads: out to the web (a new tab), or to a file of the workspace. */
export type Href = { kind: "web"; url: string } | { kind: "file"; path: string; hash: string };

interface Span {
  from: number;
  to: number;
}

export type Block = Span &
  (
    | { t: "heading"; level: number; c: Inline[] }
    | { t: "para"; c: Inline[] }
    | { t: "code"; lang: string; text: string }
    | { t: "quote"; blocks: Block[] }
    | { t: "list"; ordered: boolean; start: number; items: ListItem[] }
    | { t: "table"; head: Inline[][]; align: Align[]; rows: TableRow[] }
    | { t: "rule" }
  );

export type Align = "left" | "center" | "right" | null;
export interface ListItem extends Span {
  /** A task box: true ticked, false empty, null for an ordinary item. */
  task: boolean | null;
  blocks: Block[];
}
export interface TableRow extends Span {
  cells: Inline[][];
}

// ---- links ------------------------------------------------------------------------------------

/**
 * The address a document may link to, or null. `base` is the path of the document itself, so
 * `../PLAN.md` and `guide.md#first-day` resolve inside the workspace; a path that climbs out
 * of it is refused.
 */
export function safeHref(raw: string, base = ""): Href | null {
  // Control characters and spaces inside a scheme are how "java\nscript:" slips past a filter.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
  const url = raw.trim().replace(/[\u0000- \u007f]+/g, "");
  if (!url) return null;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
  if (scheme === "http" || scheme === "https") {
    try {
      return { kind: "web", url: new URL(url).href };
    } catch {
      return null;
    }
  }
  if (scheme === "mailto") return { kind: "web", url };
  if (scheme || url.startsWith("//")) return null;
  const [pathPart = "", hash = ""] = url.split("#");
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart.split("?")[0] ?? "");
  } catch {
    return null;
  }
  if (!decoded) return { kind: "file", path: base, hash };
  const parts = decoded.startsWith("/") ? [] : base.split("/").slice(0, -1);
  for (const seg of decoded.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? { kind: "file", path: parts.join("/"), hash } : null;
}

// ---- inline -----------------------------------------------------------------------------------

const PUNCT = /[!-/:-@[-`{-~]/;
const isWord = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/** Push text, joining it to a text node before it. */
function text(out: Inline[], v: string): void {
  if (!v) return;
  const last = out[out.length - 1];
  if (last && last.t === "text") last.v += v;
  else out.push({ t: "text", v });
}

/** The index of the `]` that closes the `[` at `open`, or -1. */
function closingBracket(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") i++;
    else if (ch === "`") {
      const end = s.indexOf("`", i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** `(address "title")` at `at`: the address and where the group ends, or null. */
function destination(s: string, at: number): { url: string; end: number } | null {
  if (s[at] !== "(") return null;
  const m =
    /^\(\s*(<[^>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/.exec(
      s.slice(at),
    );
  if (!m) return null;
  const url = (m[1] ?? "").replace(/^<|>$/g, "");
  return { url, end: at + m[0].length };
}

export function parseInline(src: string, base = ""): Inline[] {
  const out: Inline[] = [];
  let i = 0;
  const s = src;
  while (i < s.length) {
    const ch = s[i] as string;
    const rest = s.slice(i);
    if (ch === "\\" && i + 1 < s.length) {
      const next = s[i + 1] as string;
      if (next === "\n") {
        out.push({ t: "br" });
        i += 2;
        continue;
      }
      if (PUNCT.test(next)) {
        text(out, next);
        i += 2;
        continue;
      }
    }
    if (ch === "`") {
      const ticks = /^`+/.exec(rest)?.[0] ?? "`";
      const end = s.indexOf(ticks, i + ticks.length);
      if (end > 0 && s[end + ticks.length] !== "`") {
        const code = s.slice(i + ticks.length, end).replace(/\n/g, " ");
        out.push({ t: "code", v: /^ .* $/.test(code) && code.trim() ? code.slice(1, -1) : code });
        i = end + ticks.length;
        continue;
      }
      text(out, ticks);
      i += ticks.length;
      continue;
    }
    if (ch === "!" && s[i + 1] === "[") {
      const close = closingBracket(s, i + 1);
      const dest = close > 0 ? destination(s, close + 1) : null;
      if (dest) {
        out.push({ t: "image", alt: s.slice(i + 2, close) });
        i = dest.end;
        continue;
      }
    }
    if (ch === "[") {
      const close = closingBracket(s, i);
      const dest = close > 0 ? destination(s, close + 1) : null;
      if (dest) {
        out.push({
          t: "link",
          href: safeHref(dest.url, base),
          c: parseInline(s.slice(i + 1, close), base),
        });
        i = dest.end;
        continue;
      }
    }
    if (ch === "<") {
      const m = /^<((?:https?:\/\/|mailto:)[^>\s]+)>/.exec(rest);
      if (m) {
        const url = m[1] as string;
        out.push({ t: "link", href: safeHref(url, base), c: [{ t: "text", v: url }] });
        i += m[0].length;
        continue;
      }
    }
    if (ch === "h" && !isWord(s[i - 1])) {
      const m = /^https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]]/.exec(rest);
      if (m) {
        out.push({ t: "link", href: safeHref(m[0], base), c: [{ t: "text", v: m[0] }] });
        i += m[0].length;
        continue;
      }
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const run = (ch === "~" ? /^~~/ : ch === "*" ? /^\*{1,2}/ : /^_{1,2}/).exec(rest)?.[0];
      // An underscore inside a word is a name (snake_case), not emphasis.
      const opens =
        run !== undefined &&
        s[i + run.length] !== undefined &&
        !/\s/.test(s[i + run.length] as string) &&
        (ch !== "_" || !isWord(s[i - 1]));
      if (run && opens) {
        let end = -1;
        for (let j = s.indexOf(run, i + run.length + 1); j >= 0; j = s.indexOf(run, j + 1)) {
          const closes =
            !/\s/.test(s[j - 1] ?? " ") &&
            s[j - 1] !== "\\" &&
            (ch !== "_" || !isWord(s[j + run.length])) &&
            // A single mark closes on a single mark, never on half of a double one.
            (run.length === 2 || (s[j + 1] !== ch && s[j - 1] !== ch));
          if (closes) {
            end = j;
            break;
          }
        }
        if (end > i + run.length) {
          const c = parseInline(s.slice(i + run.length, end), base);
          out.push(
            ch === "~" ? { t: "del", c } : run.length === 2 ? { t: "strong", c } : { t: "em", c },
          );
          i = end + run.length;
          continue;
        }
      }
      text(out, run ?? ch);
      i += (run ?? ch).length;
      continue;
    }
    if (ch === "\n") {
      const last = out[out.length - 1];
      if (last && last.t === "text" && / {2,}$/.test(last.v)) {
        last.v = last.v.replace(/ +$/, "");
        out.push({ t: "br" });
      } else text(out, " ");
      i++;
      continue;
    }
    // Plain text up to the next character that could start something.
    const next = rest.slice(1).search(/[\\`![<h*_~\n]/);
    const take = next < 0 ? rest.length : next + 1;
    text(out, rest.slice(0, take));
    i += take;
  }
  return out;
}

/** The words of an inline run, without marks: what a heading's anchor and a label read. */
export function plainText(nodes: readonly Inline[]): string {
  return nodes
    .map((n) => {
      switch (n.t) {
        case "text":
        case "code":
          return n.v;
        case "image":
          return n.alt;
        case "br":
          return " ";
        default:
          return plainText(n.c);
      }
    })
    .join("");
}

// ---- blocks -----------------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>[ ]?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( +|$)(.*)$/;
const TABLE_RULE = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** The cells of a table line; a pipe inside code or after a backslash is not a divider. */
function cellsOf(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let code = false;
  const s = line.trim();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "`") {
      code = !code;
      cur += ch;
    } else if (ch === "|" && !code) {
      cells.push(cur);
      cur = "";
    } else cur += ch;
  }
  cells.push(cur);
  if (s.startsWith("|")) cells.shift();
  if (s.endsWith("|") && !s.endsWith("\\|")) cells.pop();
  return cells.map((c) => c.trim());
}

const startsBlock = (line: string): boolean =>
  FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);

/** Parse `lines`, whose first line is line `first` of the file. */
function parseBlocks(lines: string[], first: number, base: string, depth: number): Block[] {
  const out: Block[] = [];
  let i = 0;
  const no = (index: number) => first + index;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1] as string;
      const start = i;
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const l = lines[i] as string;
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l)?.[1];
        if (close && close[0] === mark[0] && close.length >= mark.length) break;
        body.push(l);
        i++;
      }
      const end = Math.min(i, lines.length - 1);
      i++;
      out.push({
        t: "code",
        lang: fence[2] ?? "",
        text: body.join("\n"),
        from: no(start),
        to: no(end),
      });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push({
        t: "heading",
        level: (heading[1] as string).length,
        c: parseInline((heading[2] ?? "").trim(), base),
        from: no(i),
        to: no(i),
      });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ t: "rule", from: no(i), to: no(i) });
      i++;
      continue;
    }
    if (QUOTE.test(line) && depth < 8) {
      const start = i;
      const inner: string[] = [];
      while (i < lines.length) {
        const l = lines[i] as string;
        if (QUOTE.test(l)) inner.push(l.replace(QUOTE, ""));
        // A plain line right after quoted text continues the quote (a lazy line).
        else if (l.trim() && !startsBlock(l) && inner[inner.length - 1]?.trim()) inner.push(l);
        else break;
        i++;
      }
      out.push({
        t: "quote",
        blocks: parseBlocks(inner, no(start), base, depth + 1),
        from: no(start),
        to: no(i - 1),
      });
      continue;
    }
    const item = ITEM.exec(line);
    if (item && depth < 8) {
      const ordered = /\d/.test(item[2] as string);
      const bullet = ordered ? ((item[2] as string).slice(-1) as string) : (item[2] as string);
      const start = i;
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = ITEM.exec(lines[i] as string);
        if (!m) break;
        const mark = m[2] as string;
        if (/\d/.test(mark) !== ordered || (ordered ? mark.slice(-1) : mark) !== bullet) break;
        const indent = (m[1] as string).length + mark.length + Math.min((m[3] as string).length, 4);
        const at = i;
        const body: string[] = [m[4] as string];
        i++;
        let lastSaid = at;
        while (i < lines.length) {
          const l = lines[i] as string;
          if (!l.trim()) {
            body.push("");
            i++;
            continue;
          }
          const lead = /^ */.exec(l)?.[0].length ?? 0;
          if (lead >= Math.min(indent, 4)) {
            body.push(l.slice(Math.min(lead, indent)));
            lastSaid = i;
            i++;
            continue;
          }
          // A plain line right under the item's text continues its paragraph.
          if (!startsBlock(l) && (body[body.length - 1] ?? "").trim()) {
            body.push(l.trim());
            lastSaid = i;
            i++;
            continue;
          }
          break;
        }
        // Blank lines after the item's last text belong to nobody.
        i = lastSaid + 1;
        const kept = body.slice(0, lastSaid - at + 1);
        const task = /^\[( |x|X)\][ \t]+/.exec(kept[0] ?? "");
        if (task) kept[0] = (kept[0] ?? "").slice(task[0].length);
        items.push({
          task: task ? task[1] !== " " : null,
          blocks: parseBlocks(kept, no(at), base, depth + 1),
          from: no(at),
          to: no(lastSaid),
        });
        // A blank line between items keeps the list going.
        let peek = i;
        while (peek < lines.length && !(lines[peek] as string).trim()) peek++;
        if (peek < lines.length && ITEM.test(lines[peek] as string)) i = peek;
      }
      out.push({
        t: "list",
        ordered,
        start: ordered ? Number.parseInt(item[2] as string, 10) : 1,
        items,
        from: no(start),
        to: items[items.length - 1]?.to ?? no(start),
      });
      continue;
    }
    if (
      line.includes("|") &&
      TABLE_RULE.test(lines[i + 1] ?? "") &&
      (lines[i + 1] ?? "").includes("-")
    ) {
      const head = cellsOf(line);
      const rule = cellsOf(lines[i + 1] as string);
      if (head.length === rule.length && head.length > 0) {
        const start = i;
        const align: Align[] = rule.map((c) =>
          c.startsWith(":") && c.endsWith(":")
            ? "center"
            : c.endsWith(":")
              ? "right"
              : c.startsWith(":")
                ? "left"
                : null,
        );
        const rows: TableRow[] = [];
        i += 2;
        while (i < lines.length) {
          const l = lines[i] as string;
          if (!l.trim() || !l.includes("|") || startsBlock(l)) break;
          const cells = cellsOf(l);
          rows.push({
            cells: head.map((_, k) => parseInline(cells[k] ?? "", base)),
            from: no(i),
            to: no(i),
          });
          i++;
        }
        out.push({
          t: "table",
          head: head.map((c) => parseInline(c, base)),
          align,
          rows,
          from: no(start),
          to: no(i - 1),
        });
        continue;
      }
    }
    // A paragraph: lines up to a blank one or the start of another block.
    const start = i;
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i] as string;
      if (!l.trim() || (i > start && startsBlock(l))) break;
      para.push(l.replace(/^ {1,3}(?! )/, ""));
      i++;
    }
    out.push({
      t: "para",
      c: parseInline(para.join("\n").replace(/[ \t]+$/, ""), base),
      from: no(start),
      to: no(i - 1),
    });
  }
  return out;
}

/** A Markdown text as blocks. `path` is the document's own path, for the links inside it. */
export function parseMarkdown(src: string, path = ""): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  return parseBlocks(lines, 1, path, 0);
}

/** A heading's anchor, the way a `#fragment` names it: lower case, words joined by hyphens. */
export function slugOf(words: string): string {
  return words
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

/** The first heading's words, for a document's name where one is wanted; null when it has none. */
export function titleOf(blocks: readonly Block[]): string | null {
  const h = blocks.find((b) => b.t === "heading");
  return h && h.t === "heading" ? plainText(h.c).trim() || null : null;
}

/**
 * Whether a span of the file holds a line a reader has not seen (`added`, 1-based line
 * numbers): the mark a changed block wears until it is read.
 */
export function touches(span: Span, added: ReadonlySet<number> | null): boolean {
  if (!added || added.size === 0) return false;
  for (let l = span.from; l <= span.to; l++) if (added.has(l)) return true;
  return false;
}
