/**
 * `henosis serve` as a process: what its help says, and what a plain kill does to it while a
 * client is connected. Runs the built CLI (`pnpm typecheck` or `pnpm build` makes it).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => resolve(typeof a === "object" && a ? a.port : 0));
    });
  });

const until = async (ok: () => boolean | Promise<boolean>, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await ok()) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
};

describe("henosis, the command", () => {
  const children: ChildProcess[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it("is built", () => {
    expect(existsSync(CLI), `${CLI} is missing: run pnpm build first`).toBe(true);
  });

  it("says in its help what a person who hosts it needs: the address, the tenancy, the keys' secret", () => {
    const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
    const text = `${help.stdout}${help.stderr}`;
    expect(text).toContain("[--host 127.0.0.1]");
    expect(text).toContain("HENOSIS_TENANCY=shared|workspaces");
    expect(text).toContain("HENOSIS_KEYS_SECRET");
    expect(text).toContain("HENOSIS_OFFLINE=1 blocks every provider call, workspace keys included");
    expect(text).not.toContain("blocks the Claude adapter");
  });

  it("stops on a plain kill with a client connected: the client is told, the process ends, the port is free", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-serve-"));
    roots.push(root);
    const port = await freePort();
    const child = spawn(process.execPath, [CLI, "serve", "--port", String(port), "--dir", root], {
      env: { ...process.env, HENOSIS_OFFLINE: "1" },
      stdio: "ignore",
    });
    children.push(child);
    let exit: number | null | "signal" = null;
    let exited = false;
    child.on("exit", (code, signal) => {
      exited = true;
      exit = signal ? "signal" : code;
    });
    const up = await until(
      () =>
        fetch(`http://127.0.0.1:${port}/health`).then(
          (r) => r.ok,
          () => false,
        ),
      10_000,
    );
    expect(up).toBe(true);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    let closed = false;
    ws.on("close", () => {
      closed = true;
    });
    ws.on("error", () => {});
    ws.send(
      JSON.stringify({
        type: "join",
        sessionId: "stays-open",
        branch: "main",
        actor: { id: "ana", kind: "human", name: "Ana" },
      }),
    );
    await new Promise<void>((r) => ws.once("message", () => r()));

    // A plain kill. The client does nothing: it is the server that must let go.
    child.kill("SIGTERM");
    expect(await until(() => closed, 3000)).toBe(true);
    expect(await until(() => exited, 4000)).toBe(true);
    expect(exit).toBe(0);
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    // The same store opens again on the same port, once the first process is gone.
    const again = spawn(process.execPath, [CLI, "serve", "--port", String(port), "--dir", root], {
      env: { ...process.env, HENOSIS_OFFLINE: "1" },
      stdio: "ignore",
    });
    children.push(again);
    const back = await until(
      () =>
        fetch(`http://127.0.0.1:${port}/health`).then(
          (r) => r.ok,
          () => false,
        ),
      10_000,
    );
    expect(back).toBe(true);
    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
      sessions: string[];
    };
    expect(health.sessions).toContain("stays-open");
  }, 40_000);
});
