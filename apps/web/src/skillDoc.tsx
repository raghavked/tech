/**
 * A skill's body rendered as a document (docs/22_skills.md). A small Markdown reader: headings,
 * paragraphs, ordered and unordered lists, fenced code, block quotes, rules, and inline code,
 * bold, italic and links. It builds React elements and never sets HTML, so a body is shown as
 * its author wrote it and nothing in it runs. Links open only http(s) addresses.
 */
import type { ReactNode } from "react";

type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "para"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "code"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "rule" };

/** The blocks of a Markdown text, in order. Exported for the test. */
export function blocksOfMarkdown(src: string): Block[] {
  const out: Block[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: "para", text: para.join(" ") });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      out.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      flush();
      out.push({ kind: "heading", level: (h[1] ?? "#").length, text: h[2] ?? "" });
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      out.push({ kind: "rule" });
      continue;
    }
    const item = line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/);
    if (item) {
      flush();
      const ordered = item[2] !== undefined;
      const last = out[out.length - 1];
      if (last?.kind === "list" && last.ordered === ordered) last.items.push(item[3] ?? "");
      else out.push({ kind: "list", ordered, items: [item[3] ?? ""] });
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      flush();
      const last = out[out.length - 1];
      if (last?.kind === "quote") last.text += ` ${quote[1] ?? ""}`;
      else out.push({ kind: "quote", text: quote[1] ?? "" });
      continue;
    }
    // A line indented under a list item continues it.
    const last = out[out.length - 1];
    if (para.length === 0 && last?.kind === "list" && /^\s{2,}\S/.test(line)) {
      last.items[last.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return out;
}

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\([^)\s]+\))/g;

/** Inline code, bold, italic and links inside one line of text. */
function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    const i = m.index ?? 0;
    if (i > at) out.push(text.slice(at, i));
    const tok = m[0];
    const k = `${key}-${n++}`;
    if (tok.startsWith("`")) out.push(<code key={k}>{tok.slice(1, -1)}</code>);
    else if (tok.startsWith("**")) out.push(<strong key={k}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith("*")) out.push(<em key={k}>{tok.slice(1, -1)}</em>);
    else {
      const link = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      const href = link?.[2] ?? "";
      if (link && /^https?:\/\//i.test(href))
        out.push(
          <a key={k} href={href} target="_blank" rel="noreferrer noopener">
            {link[1]}
          </a>,
        );
      else out.push(link?.[1] ?? tok);
    }
    at = i + tok.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** The body as a document. Headings start one level under the page's own. */
export function SkillDoc({ body, className = "" }: { body: string; className?: string }) {
  const blocks = blocksOfMarkdown(body);
  return (
    <div className={`sk-doc${className ? ` ${className}` : ""}`}>
      {blocks.map((b, i) => {
        const key = `b${i}`;
        switch (b.kind) {
          case "heading": {
            // The page's h1 is the skill's name; a body's own `#` sits under it.
            const level = Math.min(6, b.level + 1);
            const text = inline(b.text, key);
            if (level === 2) return <h2 key={key}>{text}</h2>;
            if (level === 3) return <h3 key={key}>{text}</h3>;
            if (level === 4) return <h4 key={key}>{text}</h4>;
            return <h5 key={key}>{text}</h5>;
          }
          case "para":
            return <p key={key}>{inline(b.text, key)}</p>;
          case "list": {
            const items = b.items.map((it, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a body's list never reorders
              <li key={`${key}-${j}`}>{inline(it, `${key}-${j}`)}</li>
            ));
            return b.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>;
          }
          case "code":
            return (
              <pre key={key}>
                <code>{b.text}</code>
              </pre>
            );
          case "quote":
            return <blockquote key={key}>{inline(b.text, key)}</blockquote>;
          default:
            return <hr key={key} />;
        }
      })}
    </div>
  );
}
