/**
 * The mail that says something waits on a person (docs/30_notifications.md): plain text that
 * reads whole on its own and a simple HTML part, each with a link to the thing and a link
 * that stops these mails with one click and no sign-in.
 *
 * The stop link carries a signed token: the person's id and an HMAC of it under a key derived
 * from the server's own secret. It names one switch of one person and nothing else, so it
 * needs no expiry and no session; a token nobody signed is refused.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { countsOf, type NoticeText } from "./reachRules.js";

/** What a mailer is handed. `packages/email`'s `Mailer` takes exactly this. */
export interface NoticeEmail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  headers?: Record<string, string>;
}

export interface NoticeMailer {
  send(email: NoticeEmail): Promise<unknown>;
}

const b64u = (b: Uint8Array | string): string => Buffer.from(b).toString("base64url");

const stopKey = (secret: string): Buffer =>
  createHmac("sha256", secret).update("henosis stop these emails v1").digest();

/** The token of a person's stop link. */
export function stopToken(secret: string, userId: string): string {
  const sig = createHmac("sha256", stopKey(secret)).update(userId).digest();
  return `${b64u(userId)}.${b64u(sig)}`;
}

/** The person a stop token was signed for, or null when this server did not sign it. */
export function readStopToken(secret: string, token: string): string | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || token.length > 2048) return null;
  let userId: string;
  let given: Buffer;
  try {
    userId = Buffer.from(token.slice(0, dot), "base64url").toString("utf8");
    given = Buffer.from(token.slice(dot + 1), "base64url");
  } catch {
    return null;
  }
  if (!userId || b64u(userId) !== token.slice(0, dot)) return null;
  const want = createHmac("sha256", stopKey(secret)).update(userId).digest();
  return given.length === want.length && timingSafeEqual(given, want) ? userId : null;
}

/** The web app's address of a client route (`#/p/x/s/y`) under the address the app is served at. */
export function appLink(appUrl: string, route: string): string {
  const base = appUrl
    .trim()
    .replace(/\/?#.*$/, "")
    .replace(/\/+$/, "");
  return `${base}/${route.startsWith("#") ? route : `#${route}`}`;
}

/** Where the stop link points: the API beside the app, on the app's own origin. */
export function stopLink(appUrl: string, token: string): string {
  return `${new URL(appUrl).origin}${STOP_PATH}?t=${encodeURIComponent(token)}`;
}

export const STOP_PATH = "/api/push/mail/stop";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const WHY =
  "You get this because something in Henosis waits on you and no device of yours was reached.";

const FONT =
  "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1c1b19";

/** One thing or several, as one message: the sentence of each, where it is, and its link. */
export function renderNoticeMail(input: { items: NoticeText[]; appUrl: string; stopUrl: string }): {
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
} {
  const { items, appUrl, stopUrl } = input;
  const one = items.length === 1 ? items[0] : undefined;
  const subject = one
    ? one.title.replace(/\.$/, "")
    : `${items.length} things wait on you in Henosis`;
  const inbox = appLink(appUrl, "#/inbox");
  const lines: string[] = [];
  const rows: string[] = [];
  if (!one) {
    lines.push(`${items.length} things wait on you: ${countsOf(items)}.`, "");
    rows.push(
      `<p style="margin:0 0 16px">${escapeHtml(`${items.length} things wait on you: ${countsOf(items)}.`)}</p>`,
    );
  }
  for (const i of items) {
    const url = appLink(appUrl, i.route);
    lines.push(i.title);
    if (i.body) lines.push(i.body);
    lines.push(`Open it: ${url}`, "");
    rows.push(
      `<p style="margin:0 0 16px"><strong style="font-weight:600">${escapeHtml(i.title)}</strong>${
        i.body ? `<br><span style="color:#6b6862">${escapeHtml(i.body)}</span>` : ""
      }<br><a href="${escapeHtml(url)}" style="color:#1c1b19">Open it</a></p>`,
    );
  }
  if (!one) lines.push(`Everything that waits on you: ${inbox}`, "");
  lines.push(WHY, `Stop these emails: ${stopUrl}`);
  const html = `<!doctype html>
<html lang="en">
<body style="margin:0;padding:24px;background:#ffffff;${FONT}">
<div style="max-width:520px">
${rows.join("\n")}
${one ? "" : `<p style="margin:0 0 16px"><a href="${escapeHtml(inbox)}" style="color:#1c1b19">Everything that waits on you</a></p>\n`}<p style="margin:24px 0 0;font-size:13px;color:#6b6862">${escapeHtml(WHY)} <a href="${escapeHtml(stopUrl)}" style="color:#6b6862">Stop these emails</a></p>
</div>
</body>
</html>
`;
  return {
    subject,
    text: `${lines.join("\n")}\n`,
    html,
    headers: {
      // A mail client's own unsubscribe button posts here; the link in the text does the same on a click.
      "List-Unsubscribe": `<${stopUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      "X-Henosis-Notice": String(items.length),
    },
  };
}

/** The page the stop link answers with: what happened, and how to have the mails again. */
export function stopPage(state: "stopped" | "resumed" | "refused", token: string): string {
  const sentence =
    state === "stopped"
      ? "Henosis will send you no more emails about things that wait on you."
      : state === "resumed"
        ? "Henosis will email you again when something waits on you and no device of yours is reached."
        : "This link is not one this server made, so nothing was changed.";
  const more =
    state === "stopped"
      ? `<p>Notices on your devices are not changed by this. You can turn the emails on again in Settings, Notifications, or here:</p>
<form method="post" action="${STOP_PATH}?t=${encodeURIComponent(token)}&amp;resume=1"><button type="submit">Send them again</button></form>`
      : state === "resumed"
        ? `<form method="post" action="${STOP_PATH}?t=${encodeURIComponent(token)}"><button type="submit">Stop these emails</button></form>`
        : "<p>Open Settings, Notifications in Henosis to choose what you are sent.</p>";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Henosis emails</title>
<style>
body{margin:0;padding:32px 16px;background:#faf9f7;color:#1c1b19;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
main{max-width:480px;margin:0 auto}
h1{font-size:20px;font-weight:600;margin:0 0 12px}
p{margin:0 0 16px}
button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid #1c1b19;background:#1c1b19;color:#fff;cursor:pointer}
button:focus-visible{outline:2px solid #1c1b19;outline-offset:2px}
@media (prefers-color-scheme: dark){body{background:#161513;color:#f1efea}button{background:#f1efea;color:#161513;border-color:#f1efea}button:focus-visible{outline-color:#f1efea}}
</style>
</head>
<body>
<main>
<h1>${state === "refused" ? "Nothing was changed" : state === "stopped" ? "Emails are off" : "Emails are on"}</h1>
<p>${escapeHtml(sentence)}</p>
${more}
</main>
</body>
</html>
`;
}
