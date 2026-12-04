/**
 * `henosis vapid` and what `henosis serve` does with a push key pair (docs/30_notifications.md).
 * Runs the built CLI (`pnpm typecheck` or `pnpm build` makes it).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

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

const until = async (ok: () => Promise<boolean>, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await ok().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
};

describe("henosis vapid", () => {
  const children: ChildProcess[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  const serve = async (env: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "henosis-vapid-serve-"));
    roots.push(root);
    const port = await freePort();
    const child = spawn(process.execPath, [CLI, "serve", "--port", String(port), "--dir", root], {
      env: { ...process.env, HENOSIS_OFFLINE: "1", ...env },
      stdio: "ignore",
    });
    children.push(child);
    const view = async () =>
      (await (await fetch(`http://127.0.0.1:${port}/api/push?user=ana`)).json()) as {
        push: { on: boolean; publicKey: string | null };
        email: { available: boolean };
      };
    expect(await until(async () => (await view()).push !== undefined, 15_000)).toBe(true);
    return { root, view };
  };

  it("prints a new pair as the two lines the environment takes, and a different pair each time", () => {
    const run = () => spawnSync(process.execPath, [CLI, "vapid"], { encoding: "utf8" });
    const one = run();
    expect(one.status).toBe(0);
    const lines = one.stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    // A P-256 public key is 65 bytes and a private key 32, both base64url without padding.
    expect(lines[0]).toMatch(/^HENOSIS_VAPID_PUBLIC_KEY=[A-Za-z0-9_-]{87}$/);
    expect(lines[1]).toMatch(/^HENOSIS_VAPID_PRIVATE_KEY=[A-Za-z0-9_-]{43}$/);
    // What to do with them is said beside, not in what a script would capture.
    expect(one.stderr).toContain("HENOSIS_VAPID_SUBJECT");
    expect(one.stderr).toContain("Keep the private key secret");
    expect(run().stdout).not.toBe(one.stdout);
    const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
    expect(`${help.stdout}${help.stderr}`).toContain("HENOSIS_VAPID_PUBLIC_KEY");
  });

  it("serves with the pair from the environment, and a folder store keeps one of its own without it", async () => {
    const pair = Object.fromEntries(
      spawnSync(process.execPath, [CLI, "vapid"], { encoding: "utf8" })
        .stdout.trim()
        .split("\n")
        .map((l) => l.split("=") as [string, string]),
    );
    const given = await serve(pair);
    expect((await given.view()).push).toEqual({
      on: true,
      publicKey: pair.HENOSIS_VAPID_PUBLIC_KEY,
    });
    // The environment's pair is not written beside the store.
    expect(existsSync(join(given.root, "vapid.json"))).toBe(false);

    const own = await serve({});
    const view = await own.view();
    expect(view.push.on).toBe(true);
    expect(view.push.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(view.push.publicKey).not.toBe(pair.HENOSIS_VAPID_PUBLIC_KEY);
    expect(existsSync(join(own.root, "vapid.json"))).toBe(true);
    // No mailer was named: nothing is mailed, and the page is told so.
    expect(view.email.available).toBe(false);
  });

  it("refuses to start on half a pair, with a sentence that says what to do", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-vapid-bad-"));
    roots.push(root);
    const run = spawnSync(process.execPath, [CLI, "serve", "--port", "0", "--dir", root], {
      encoding: "utf8",
      env: { ...process.env, HENOSIS_OFFLINE: "1", HENOSIS_VAPID_PUBLIC_KEY: "abc" },
      timeout: 15_000,
    });
    // It ends at once with the usage code; it does not sit on the port answering "still loading".
    expect(run.status).toBe(2);
    expect(run.stderr).toContain(
      "henosis: Set both HENOSIS_VAPID_PUBLIC_KEY and HENOSIS_VAPID_PRIVATE_KEY, or neither.",
    );
  });
});
