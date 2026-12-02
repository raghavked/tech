/**
 * The hosted function (api/server.ts) while its store loads: a request waits a moment for the
 * server to be built, and when the build takes longer it is answered 503 with Retry-After and
 * "still loading", health included, instead of being held until the platform ends it.
 *
 * The database here is a socket that accepts a connection and never says anything, so the
 * build never finishes: nothing outside this process is reached.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

describe("the hosted function while its store loads", () => {
  let root: string;
  let http: Server;
  let base: string;
  const sockets = new Set<Socket>();
  const silent = createServer((s) => {
    sockets.add(s);
    s.on("error", () => {});
  });
  const saved = { ...process.env };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "henosis-fn-"));
    const dbPort = await new Promise<number>((r) =>
      silent.listen(0, "127.0.0.1", () => {
        const a = silent.address();
        r(typeof a === "object" && a ? a.port : 0);
      }),
    );
    process.env.HENOSIS_STORE = "postgres";
    process.env.HENOSIS_DATABASE_URL = `postgres://henosis@127.0.0.1:${dbPort}/henosis`;
    process.env.HENOSIS_DIR = root;
    process.env.HENOSIS_BOOT_WAIT_MS = "60";
    delete process.env.HENOSIS_AUTH;
    http = (await import("../../../api/server.js")).default as Server;
    const port = await new Promise<number>((r) =>
      http.listen(0, "127.0.0.1", () => {
        const a = http.address();
        r(typeof a === "object" && a ? a.port : 0);
      }),
    );
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    process.env = saved;
    http.closeAllConnections();
    await new Promise<void>((r) => http.close(() => r()));
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => silent.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  });

  it("answers 503 with Retry-After and one sentence, on health and on any route", async () => {
    for (const path of ["/api/health", "/api/server/api/me", "/api/server?__path=/api/glance"]) {
      const t0 = Date.now();
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("2");
      expect(await res.json()).toEqual({
        ok: false,
        loading: true,
        error: "The server is still loading. Try again in a moment.",
      });
      // It waited for the build first, and not for long.
      expect(Date.now() - t0).toBeLessThan(5000);
    }
  });

  it("refuses a socket the same way", async () => {
    const refusal = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws`);
      ws.on("unexpected-response", (_req, res) => resolve(String(res.statusCode)));
      ws.on("error", (err) => resolve(err.message));
      ws.on("open", () => resolve("open"));
    });
    expect(refusal).toMatch(/503/);
  });
});
