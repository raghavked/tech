/**
 * What a connector's answer carried, read from the answer's own structure (docs/24_connectors.md).
 * Two things are taken from a `tools/call` result, beside the text the model is handed:
 *
 *   DOCUMENTS (`documentsOf`): a document's text with where it lives, so a person can open what
 *   the agent read beside the conversation (docs/23_work_panel.md, "A connected document"). A
 *   document is
 *     - an embedded MCP resource with text: a content item `{ type: "resource", resource:
 *       { uri, text, title? } }`; or
 *     - an object in the result's `structuredContent`, or in a text item that is JSON, that has
 *       a text (`text`, `content`, `markdown` or `body`) AND a link (`url`, `uri`, `link`,
 *       `webViewLink`, `web_url`, `permalink` or `href`), as a Drive or a Notion connector
 *       returns a file or a page. It is looked for on the object itself, in an array, and in
 *       an array one key down (`documents`, `results`, `items`, `files`, `pages`, `data`,
 *       `records`).
 *   An answer that is only prose is not a document: nothing says what it is or where it lives.
 *
 *   IDENTIFIERS (`returnedOf`): what came back by name and never by content, for the audit
 *   trail (docs/26_governance.md): a count of the items, and for each a title, an id or an
 *   address where the result carries one. An address is kept without its query, its fragment
 *   and any name and password in it, since a signed link carries a credential there.
 *
 * Both are pure functions of the result. Neither changes what the model is handed.
 */

/** A document as the connector returned it. */
export interface CarriedDocument {
  title: string;
  /** The source link as the connector gave it; empty when an embedded resource had none. */
  uri: string;
  text: string;
}

/** How many documents one answer may carry, and how many identifiers one call keeps. */
export const MAX_DOCUMENTS_PER_CALL = 8;
export const MAX_RETURNED_IDS = 20;
const MAX_ID_CHARS = 200;
/** How many objects of one answer are looked at. */
const MAX_ITEMS = 200;

const TEXT_KEYS = ["text", "content", "markdown", "body"] as const;
const LINK_KEYS = ["url", "uri", "link", "webViewLink", "web_url", "permalink", "href"] as const;
const TITLE_KEYS = ["title", "name", "subject"] as const;
const ID_KEYS = ["id", "key", "number"] as const;
const LIST_KEYS = ["documents", "results", "items", "files", "pages", "data", "records"] as const;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

function first(o: Json, keys: readonly string[]): string {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
}

/** An address without what may carry a credential: no query, no fragment, no name or password. */
export function bareAddress(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol === "http:" || u.protocol === "https:") return `${u.origin}${u.pathname}`;
    // Another scheme (`notion://page/1`, `file:///a`): the same, read as text.
    return raw.replace(/[?#].*$/, "").replace(/\/\/[^/@]*@/, "//");
  } catch {
    return raw.replace(/[?#].*$/, "");
  }
}

const oneLine = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);

/** The last part of an address, as a title of last resort. */
function tail(uri: string): string {
  const bare = bareAddress(uri).replace(/\/+$/, "");
  return decodeURIComponent(bare.slice(bare.lastIndexOf("/") + 1) || bare).slice(0, 120);
}

/** The objects an answer is made of: the content items, and what the structured part lists. */
function itemsOf(result: unknown): { content: Json[]; listed: Json[] } {
  const r = isRecord(result) ? result : {};
  const content = (Array.isArray(r.content) ? r.content : []).filter(isRecord);
  const listed: Json[] = [];
  const take = (v: unknown) => {
    if (listed.length >= MAX_ITEMS) return;
    if (Array.isArray(v)) {
      for (const x of v) if (isRecord(x) && listed.length < MAX_ITEMS) listed.push(x);
      return;
    }
    if (!isRecord(v)) return;
    const lists = LIST_KEYS.filter((k) => Array.isArray(v[k]));
    if (lists.length === 0) listed.push(v);
    for (const k of lists) take(v[k]);
  };
  if (r.structuredContent !== undefined) take(r.structuredContent);
  else
    for (const item of content) {
      if (item.type !== "text" || typeof item.text !== "string") continue;
      const text = item.text.trim();
      if (!/^[[{]/.test(text)) continue;
      try {
        take(JSON.parse(text));
      } catch {
        // Text that only looks like JSON is prose.
      }
    }
  return { content, listed };
}

/** The documents an answer carried, in the order it gave them. */
export function documentsOf(result: unknown): CarriedDocument[] {
  const { content, listed } = itemsOf(result);
  const out: CarriedDocument[] = [];
  const push = (d: CarriedDocument) => {
    if (out.length < MAX_DOCUMENTS_PER_CALL && d.text.trim()) out.push(d);
  };
  for (const item of content) {
    const res = item.type === "resource" && isRecord(item.resource) ? item.resource : null;
    if (!res || typeof res.text !== "string") continue;
    const uri = typeof res.uri === "string" ? res.uri : "";
    push({
      title: oneLine(first(res, TITLE_KEYS) || tail(uri) || "Untitled", 200),
      uri: uri.slice(0, 2000),
      text: res.text,
    });
  }
  for (const o of listed) {
    const text = TEXT_KEYS.map((k) => o[k]).find((v) => typeof v === "string" && v.trim());
    const link = first(o, LINK_KEYS);
    if (typeof text !== "string" || !link) continue;
    push({
      title: oneLine(first(o, TITLE_KEYS) || tail(link) || "Untitled", 200),
      uri: link.slice(0, 2000),
      text,
    });
  }
  return out;
}

/** What came back, by name: a count and the identifiers the answer carried. Never content. */
export function returnedOf(result: unknown): { count: number; ids: string[] } {
  const { content, listed } = itemsOf(result);
  const ids: string[] = [];
  const push = (id: string) => {
    const line = oneLine(id, MAX_ID_CHARS);
    if (line && !ids.includes(line) && ids.length < MAX_RETURNED_IDS) ids.push(line);
  };
  let named = 0;
  for (const item of content) {
    const res =
      item.type === "resource" && isRecord(item.resource)
        ? item.resource
        : item.type === "resource_link"
          ? item
          : null;
    if (!res) continue;
    named += 1;
    const uri = typeof res.uri === "string" ? bareAddress(res.uri) : "";
    push([first(res, TITLE_KEYS), uri].filter(Boolean).join(" · "));
  }
  for (const o of listed) {
    const link = first(o, LINK_KEYS);
    const where = link ? bareAddress(link) : first(o, ID_KEYS);
    push([first(o, TITLE_KEYS), where].filter(Boolean).join(" · "));
  }
  // What the answer lists when it lists anything; else its parts.
  const count = listed.length + named || content.length;
  return { count, ids };
}
