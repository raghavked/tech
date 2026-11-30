/**
 * The static preview of an HTML file in the workspace (the Work panel's Preview view).
 *
 * `previewDocument` builds the one string an iframe's `srcdoc` takes: the file itself with the
 * stylesheets and scripts it names by a relative path read from the workspace and set inline.
 * Nothing is fetched to draw it and nothing it does can be fetched:
 *
 * - the iframe is sandboxed with `allow-scripts` only (`PREVIEW_SANDBOX`): no same origin, so
 *   it has an opaque origin and reads no cookie, no storage and nothing of the app around it;
 *   no forms, no popups, no top navigation, no downloads;
 * - a Content-Security-Policy set as the first thing in the document allows inline style and
 *   script and `data:` images and fonts, and no request of any kind (`default-src 'none'`):
 *   no fetch, no socket, no remote image, script, font or frame;
 * - a link or a form inside the page does nothing (a first script stops the click), so the
 *   frame stays on the page it was given.
 *
 * What is not inlined is listed in `missing` so the view can say so: a stylesheet or script
 * the workspace does not hold, and anything asked for from the network.
 */

/** The iframe's `sandbox`: scripts run, and nothing else is allowed. */
export const PREVIEW_SANDBOX = "allow-scripts";

/** No request leaves the frame; what is inline or `data:` draws. */
export const PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'";

/** Stops a click on a link and a form's submit before the page's own scripts hear of them. */
const STAY =
  "addEventListener('click',function(e){var t=e.target;while(t&&t.nodeType===1){if(t.tagName==='A'&&t.hasAttribute('href')){var h=t.getAttribute('href')||'';if(h.charAt(0)!=='#')e.preventDefault();return}t=t.parentNode}},true);addEventListener('submit',function(e){e.preventDefault()},true);";

export interface PreviewResult {
  srcdoc: string;
  /** Workspace files set inline, in the order the page names them. */
  inlined: string[];
  /** What the page asks for that the preview does not load, as the page wrote it. */
  missing: string[];
}

/** A relative reference from `base` (a workspace path) to a workspace path, or null. */
export function resolveRelative(base: string, ref: string): string | null {
  const clean = ref.trim().split("#")[0]?.split("?")[0] ?? "";
  if (!clean || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean) || clean.startsWith("//")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    return null;
  }
  const parts = decoded.startsWith("/") ? [] : base.split("/").slice(0, -1);
  for (const seg of decoded.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join("/") : null;
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null;
};

/** The paths a page names that the preview would inline, so the view can ask for their content. */
export function previewNeeds(path: string, html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/\brel\s*=\s*["']?[^"'>]*stylesheet/i.test(m[0])) continue;
    const to = resolveRelative(path, attr(m[0], "href") ?? "");
    if (to) out.add(to);
  }
  for (const m of html.matchAll(/<script\b[^>]*>/gi)) {
    const to = resolveRelative(path, attr(m[0], "src") ?? "");
    if (to) out.add(to);
  }
  return [...out];
}

/**
 * The page with its relative stylesheets and scripts inline and the policy in place.
 * `read` answers a workspace path with its content, or null when the workspace has no such file.
 */
export function previewDocument(
  path: string,
  html: string,
  read: (workspacePath: string) => string | null,
): PreviewResult {
  const inlined: string[] = [];
  const missing: string[] = [];
  let out = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\brel\s*=\s*["']?[^"'>]*stylesheet/i.test(tag)) return tag;
    const href = attr(tag, "href") ?? "";
    const to = resolveRelative(path, href);
    const css = to ? read(to) : null;
    if (to === null || css === null) {
      missing.push(href);
      return "";
    }
    inlined.push(to);
    // A style element ends at the first closing tag it holds: keep one from ending it early.
    return `<style data-from="${to.replace(/"/g, "&quot;")}">\n${css.replace(/<\/style/gi, "<\\/style")}\n</style>`;
  });
  out = out.replace(/<script\b([^>]*)>\s*<\/script\s*>/gi, (tag, attrs: string) => {
    const src = attr(`<script${attrs}>`, "src");
    if (src === null) return tag;
    const to = resolveRelative(path, src);
    const js = to ? read(to) : null;
    if (to === null || js === null) {
      missing.push(src);
      return "";
    }
    inlined.push(to);
    // A module's imports cannot be followed here; it runs as the one file it is.
    const kept = attrs.replace(/\ssrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, "");
    return `<script${kept} data-from="${to.replace(/"/g, "&quot;")}">\n${js.replace(/<\/script/gi, "<\\/script")}\n</script>`;
  });
  // Anything else that names the network is named back to the reader; the policy refuses it.
  for (const m of out.matchAll(/\s(?:src|href)\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi))
    if (m[1] && !missing.includes(m[1])) missing.push(m[1]);
  const head = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><script>${STAY}</script>`;
  // The policy must come before anything it governs, so it is the first thing after the
  // doctype: a script the page puts ahead of its own <head> is still under it.
  const doctype = /^\s*<!doctype[^>]*>/i.exec(out)?.[0] ?? "";
  return { srcdoc: `${doctype}${head}${out.slice(doctype.length)}`, inlined, missing };
}
