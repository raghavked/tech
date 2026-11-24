/**
 * What every HTTP route shares: the bearer token of a request, one bounded reader for a request
 * body, and a small rate limit for writes. A body is read once, to a fixed size, and a body that
 * is too large, not JSON or not an object is a refusal the route answers (400 or 413), never an
 * exception inside a promise that nobody catches.
 */
import type { IncomingMessage } from "node:http";

/** The largest request body any route reads. */
export const MAX_BODY_BYTES = 64 * 1024;
/** The largest websocket frame the server parses. */
export const MAX_FRAME_BYTES = 256 * 1024;

/** A request the route refuses before doing anything with it. */
export class RequestError extends Error {
  constructor(
    readonly status: 400 | 413 | 429,
    message: string,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

/** The token a request carries: `authorization: Bearer <token>` or `?token=` (dev: the shared token; oidc: the ID token). */
export function bearerOf(req: IncomingMessage, url: URL): string | null {
  const h = req.headers.authorization;
  if (typeof h === "string" && h.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  return url.searchParams.get("token");
}

/** The request body as text, refused past `limit` bytes (the rest of the request is dropped). */
export function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (refused) {
        // A little more is let through so the client reads the answer; a sender that keeps
        // going well past the limit is cut off.
        if (size > limit * 8) req.destroy();
        return;
      }
      if (size > limit) {
        refused = true;
        chunks.length = 0;
        // Nothing more is kept; the answer goes out and the connection closes after it.
        reject(new RequestError(413, "The request is too large."));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!refused) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

/** The request body as a JSON object (an empty body is `{}`); anything else is a 400. */
export async function readJson(
  req: IncomingMessage,
  limit = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const text = await readBody(req, limit);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || "{}");
  } catch {
    throw new RequestError(400, "bad json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new RequestError(400, "a JSON object is required");
  return parsed as Record<string, unknown>;
}

/**
 * A token bucket per key (a person, or "anonymous"): `burst` at once, then `perSecond`. Used
 * for writes, so one person's script cannot make the server do unbounded work. Idle buckets
 * are dropped as new ones are made.
 */
export class RateLimit {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
  ) {}

  /** Take one token; false when the key has none left right now. */
  take(key: string, now = Date.now()): boolean {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= 10_000) this.sweep(now);
      b = { tokens: this.burst, at: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private sweep(now: number): void {
    for (const [key, b] of this.buckets)
      if (b.tokens + ((now - b.at) / 1000) * this.perSecond >= this.burst) this.buckets.delete(key);
  }
}
