/**
 * A parsed Markdown document as React elements (the Work panel's Document view).
 *
 * Built from the tree `parseMarkdown` gives, element by element: no HTML string is made, so a
 * document cannot bring markup of its own. Every unit a person can point at (a heading, a
 * paragraph, a list item, a table row, a code block) carries the lines of the file it came
 * from (`data-from`, `data-to`), which is how a selection is quoted back as exact lines, and
 * wears `changed` while it holds a line the reader has not seen.
 *
 * The document's headings sit one level under the page's own: a `#` is drawn as an h2.
 */
import { createElement, type ReactNode } from "react";
import { copy } from "../copy.js";
import {
  type Align,
  type Block,
  type Href,
  type Inline,
  plainText,
  slugOf,
  touches,
} from "./markdown.js";

export interface MarkdownContext {
  /** Lines of the file (1-based) the reader has not seen; null when everything is read. */
  added: ReadonlySet<number> | null;
  /** Whether the workspace holds `path` at the point in view. */
  hasFile: (path: string) => boolean;
  /** The address of a workspace file in this session, for a link's `href`. */
  hrefOf: (path: string) => string;
  onOpenFile: (path: string, hash: string) => void;
}

function link(href: Href | null, children: ReactNode, key: number, ctx: MarkdownContext) {
  if (!href) return <span key={key}>{children}</span>;
  if (href.kind === "web")
    return (
      <a key={key} href={href.url} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    );
  if (!ctx.hasFile(href.path))
    return (
      <span key={key} className="md-nofile" title={copy.work.linkNotInWorkspace(href.path)}>
        {children}
      </span>
    );
  return (
    <a
      key={key}
      href={ctx.hrefOf(href.path)}
      onClick={(e) => {
        // A plain click stays in the panel; a modified one opens the link as any link.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        ctx.onOpenFile(href.path, href.hash);
      }}
    >
      {children}
    </a>
  );
}

function inline(nodes: readonly Inline[], ctx: MarkdownContext): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text":
        return n.v;
      case "code":
        // biome-ignore lint/suspicious/noArrayIndexKey: the nodes of a parsed line never reorder
        return <code key={i}>{n.v}</code>;
      case "em":
        // biome-ignore lint/suspicious/noArrayIndexKey: the nodes of a parsed line never reorder
        return <em key={i}>{inline(n.c, ctx)}</em>;
      case "strong":
        // biome-ignore lint/suspicious/noArrayIndexKey: the nodes of a parsed line never reorder
        return <strong key={i}>{inline(n.c, ctx)}</strong>;
      case "del":
        // biome-ignore lint/suspicious/noArrayIndexKey: the nodes of a parsed line never reorder
        return <del key={i}>{inline(n.c, ctx)}</del>;
      case "link":
        return link(n.href, inline(n.c, ctx), i, ctx);
      case "image":
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the nodes of a parsed line never reorder
          <span key={i} className="md-image">
            {copy.work.image(n.alt)}
          </span>
        );
      case "br":
        // biome-ignore lint/suspicious/noArrayIndexKey: the nodes of a parsed line never reorder
        return <br key={i} />;
      default:
        return null;
    }
  });
}

const alignOf = (a: Align | undefined) => (a ? { textAlign: a } : undefined);

/** The attributes of a unit a person can point at. */
function unit(span: { from: number; to: number }, ctx: MarkdownContext, cls = "") {
  const changed = touches(span, ctx.added);
  return {
    "data-unit": "",
    "data-from": span.from,
    "data-to": span.to,
    tabIndex: -1,
    className: `${cls}${changed ? " changed" : ""}`.trim() || undefined,
  };
}

/** The word a screen reader hears before a changed unit; the bar beside it is for the eye. */
function mark(span: { from: number; to: number }, ctx: MarkdownContext): ReactNode {
  return touches(span, ctx.added) ? (
    <span className="sr-only">{copy.work.changedMark} </span>
  ) : null;
}

function block(b: Block, ctx: MarkdownContext): ReactNode {
  const key = `${b.t}:${b.from}`;
  switch (b.t) {
    case "heading": {
      const words = plainText(b.c);
      return createElement(
        `h${Math.min(6, b.level + 1)}`,
        { key, id: `md-${slugOf(words)}`, ...unit(b, ctx, `md-h${b.level}`) },
        mark(b, ctx),
        ...inline(b.c, ctx),
      );
    }
    case "para":
      return (
        <p key={key} {...unit(b, ctx)}>
          {mark(b, ctx)}
          {inline(b.c, ctx)}
        </p>
      );
    case "code":
      return (
        <pre key={key} {...unit(b, ctx, "md-code")} data-lang={b.lang || undefined}>
          {mark(b, ctx)}
          <code>{b.text}</code>
        </pre>
      );
    case "rule":
      return <hr key={key} />;
    case "quote":
      return <blockquote key={key}>{b.blocks.map((x) => block(x, ctx))}</blockquote>;
    case "list": {
      const items = b.items.map((it) => {
        // A one-paragraph item reads as a line; anything more keeps its blocks.
        const only = it.blocks.length === 1 ? it.blocks[0] : undefined;
        const tight = only && only.t === "para";
        return (
          <li key={it.from} {...unit(it, ctx, it.task === null ? "" : "task")}>
            {mark(it, ctx)}
            {it.task !== null && (
              <input
                type="checkbox"
                checked={it.task}
                readOnly
                disabled
                aria-label={it.task ? copy.work.taskDone : copy.work.taskOpen}
              />
            )}
            {tight && only.t === "para"
              ? inline(only.c, ctx)
              : it.blocks.map((x) => block(x, { ...ctx, added: null }))}
          </li>
        );
      });
      return b.ordered ? (
        <ol key={key} start={b.start}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
    case "table":
      return (
        <div key={key} className="md-table">
          <table>
            <thead>
              <tr {...unit({ from: b.from, to: b.from + 1 }, ctx)}>
                {b.head.map((c, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a table's columns never reorder
                  <th key={i} scope="col" style={alignOf(b.align[i])}>
                    {inline(c, ctx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r) => (
                <tr key={r.from} {...unit(r, ctx)}>
                  {r.cells.map((c, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a table's columns never reorder
                    <td key={i} style={alignOf(b.align[i])}>
                      {i === 0 && mark(r, ctx)}
                      {inline(c, ctx)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export function MarkdownView({ blocks, ctx }: { blocks: readonly Block[]; ctx: MarkdownContext }) {
  return <>{blocks.map((b) => block(b, ctx))}</>;
}
