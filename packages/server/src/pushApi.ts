/**
 * A person's devices, quiet hours and mail switch over HTTP (reach.ts; docs/30_notifications.md).
 *
 *   GET    /api/push                         whether push and mail are on here, the server's
 *                                            public push key, the person's devices with when
 *                                            each was last reached, quiet hours, the mail switch
 *   POST   /api/push/subscribe               save one device: a browser's { platform: "web",
 *            { platform, endpoint, keys }    endpoint, keys: { p256dh, auth } }, or a native
 *            { platform, token }             shell's token. An endpoint that is not a browser
 *                                            push service's is a 400 with the sentence.
 *   PUT    /api/push/devices/:id { muted?, pausedUntil? }   what that device's Settings mutes
 *   DELETE /api/push/devices/:id             take a device off the list
 *   POST   /api/push/devices/:id/test        send that device one test notice
 *   PUT    /api/push/prefs { quiet?, email? }   quiet hours (start, end, time zone) and mail
 *   GET    /api/push/mail/stop?t=<token>     the stop link of a mail: no sign-in, a signed
 *   POST   /api/push/mail/stop?t=<token>     token; `&resume=1` on the POST turns mail on again
 *
 * Everything but the stop link is a person's own: the routes answer the person who is signed
 * in about their devices and nobody else's, and a device id that is not theirs is a 404. On
 * a server where people sign in, a request nobody signed got its 401 before it came here.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { Auth, Principal } from "./auth.js";
import { bearerOf, RequestError, readJson } from "./http.js";
import { STOP_PATH, stopPage } from "./noticeMail.js";
import { type Reach, ReachError } from "./reach.js";

export const PUSH_PATH = /^\/api\/push(?:\/(subscribe|prefs|devices)(?:\/([^/]+)(?:\/(test))?)?)?$/;

export interface PushApiContext {
  reach: Reach;
  auth: Auth;
  /** Whether a request must name the person it is signed as (a server of workspaces). */
  strict: boolean;
  /** Read the shared documents again right before a change is written (workspaceApi.ts). */
  fresh?: (() => Promise<void>) | undefined;
}

type Json = (code: number, body: unknown) => boolean;

/** `POST /api/push/subscribe`: one device of one person. */
const DeviceBody = z.object({
  userId: z.string().min(1).max(128).optional(),
  platform: z.enum(["web", "ios", "android", "desktop"]),
  token: z.string().min(1).max(4096).optional(),
  endpoint: z.string().min(1).max(2048).optional(),
  keys: z
    .object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) })
    .optional(),
  label: z.string().max(200).optional(),
  muted: z.array(z.string().max(24)).max(24).optional(),
  pausedUntil: z.number().nullable().optional(),
});

/**
 * The stop link of a mail. It is answered before anyone is asked who they are, because the
 * person following it is reading mail, not signed in; the token says whose mail stops.
 * A GET stops the mail and shows a page that says so, with a button to have it again.
 */
export function handleMailStop(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: { reach: Reach; serving: () => Promise<boolean> },
): boolean {
  if (url.pathname !== STOP_PATH) return false;
  const page = (code: number, html: string) => {
    res.writeHead(code, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    });
    res.end(html);
  };
  if (req.method !== "GET" && req.method !== "POST") {
    page(405, stopPage("refused", ""));
    return true;
  }
  const token = url.searchParams.get("t") ?? "";
  const resume = req.method === "POST" && url.searchParams.get("resume") === "1";
  // A mail client's own unsubscribe button posts a small form; nothing in it is read.
  req.resume();
  void ctx
    .serving()
    .then((mine) => {
      if (!mine) {
        res.setHeader("retry-after", "2");
        return page(503, stopPage("refused", ""));
      }
      const state = ctx.reach.stopMail(token, resume);
      return page(state ? 200 : 400, stopPage(state ?? "refused", state ? token : ""));
    })
    .catch(() => page(500, stopPage("refused", "")));
  return true;
}

/** Handle a person's push routes; false when the URL is not one of them. */
export function handlePushApi(
  req: IncomingMessage,
  url: URL,
  who: Principal | null,
  ctx: PushApiContext,
  json: Json,
): boolean {
  const m = url.pathname.match(PUSH_PATH);
  if (!m) return false;
  const method = req.method ?? "GET";
  const part = m[1] ?? null;
  const id = m[2] ? decodeURIComponent(m[2]) : null;
  const test = m[3] === "test";
  const me = who?.userId ?? url.searchParams.get("user");
  const fail = (err: unknown): boolean => {
    if (err instanceof ReachError) return json(err.status, { error: err.message });
    if (err instanceof RequestError) return json(err.status, { error: err.message });
    return json(500, { error: err instanceof Error ? err.message : String(err) });
  };
  const view = (userId: string, more: Record<string, unknown> = {}) =>
    json(200, { ...ctx.reach.view(userId), ...more });
  // A one-org server: its writes ask for the shared token where its owner set one.
  if (method !== "GET" && !ctx.auth.acceptsSharedToken(bearerOf(req, url)))
    return json(401, { error: "unauthorized" });
  const body = async (): Promise<Record<string, unknown>> => {
    const parsed = method === "DELETE" ? {} : await readJson(req);
    await ctx.fresh?.();
    return parsed;
  };

  if (part === "subscribe") {
    if (method !== "POST" || id) return json(405, { error: "POST /api/push/subscribe" });
    void body()
      .then((raw) => {
        const input = DeviceBody.safeParse(raw);
        if (!input.success)
          return json(400, {
            error:
              "A device subscribes with its platform and its token, or a browser's push address and keys.",
          });
        // The older shells name the person in the body; it must be the person asking.
        const userId = input.data.userId ?? me;
        if (!userId) return json(401, { error: "unauthorized: sign in first" });
        if (ctx.strict && userId !== who?.userId)
          return json(403, { error: "A device subscribes for the person signed in on it." });
        const device = ctx.reach.saveDevice(userId, input.data);
        return json(200, {
          ok: true,
          device: { id: device.id },
          subscriptions: ctx.reach.devices(userId).length,
        });
      })
      .catch(fail);
    return true;
  }

  if (!me) return json(401, { error: "unauthorized: sign in first" });

  if (part === null) {
    if (method !== "GET") return json(405, { error: "GET /api/push" });
    return view(me);
  }

  if (part === "prefs") {
    if (method !== "PUT" || id) return json(405, { error: "PUT /api/push/prefs" });
    void body()
      .then((raw) => {
        ctx.reach.setPrefs(me, { quiet: raw.quiet, email: raw.email });
        return view(me);
      })
      .catch(fail);
    return true;
  }

  // part === "devices"
  if (!id) return json(405, { error: "A device is named by its id." });
  const NOT_YOURS = "That device is not on your list.";
  if (test) {
    if (method !== "POST") return json(405, { error: "POST" });
    void body()
      .then(() => {
        ctx.reach.test(me, id);
        return json(202, { ok: true });
      })
      .catch(fail);
    return true;
  }
  if (method === "DELETE") {
    void body()
      .then(() => (ctx.reach.removeDevice(me, id) ? view(me) : json(404, { error: NOT_YOURS })))
      .catch(fail);
    return true;
  }
  if (method === "PUT") {
    void body()
      .then((raw) =>
        ctx.reach.setDevicePrefs(me, id, { muted: raw.muted, pausedUntil: raw.pausedUntil })
          ? view(me)
          : json(404, { error: NOT_YOURS }),
      )
      .catch(fail);
    return true;
  }
  return json(405, { error: "PUT or DELETE" });
}
