/**
 * The sealing secret from the command line: `henosis serve` takes it from a file or a command
 * and does not start when that fails, and `henosis keys rotate` beside a running server seals
 * a workspace's key again under the new secret. Runs the built CLI (`pnpm build` makes it).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const OLD = "the-old-secret-of-enough-length";
const NEW = "the-new-secret-of-enough-length";
const KEY = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-aaaa";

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
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

/** The environment without anything of the sealing secret a developer's shell may hold. */
const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env, HENOSIS_OFFLINE: "1" };
  for (const k of Object.keys(env)) if (k.startsWith("HENOSIS_KEYS_SECRET")) delete env[k];
  return env;
};

describe("henosis keys", () => {
  const children: ChildProcess[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  const serve = async (root: string, env: Record<string, string>) => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [CLI, "serve", "--port", String(port), "--dir", root], {
      env: { ...cleanEnv(), HENOSIS_TENANCY: "workspaces", ...env },
      stdio: "ignore",
    });
    children.push(child);
    const up = await until(
      () =>
        fetch(`${base}/health`).then(
          (r) => r.ok,
          () => false,
        ),
      15_000,
    );
    expect(up).toBe(true);
    return { base, child };
  };
  const health = async (base: string) =>
    ((await (await fetch(`${base}/api/health`)).json()) as { sealing: Record<string, unknown> })
      .sealing;

  it("does not start when the command that prints the secret fails, and says why without the secret", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-keys-"));
    roots.push(root);
    const failing = join(root, "fail.js");
    writeFileSync(failing, "process.stdout.write('half-a-secret-on-stdout'); process.exit(7)");
    const port = await freePort();
    const out = spawnSync(
      process.execPath,
      [CLI, "serve", "--port", String(port), "--dir", join(root, "store")],
      {
        env: { ...cleanEnv(), HENOSIS_KEYS_SECRET_COMMAND: `${process.execPath} ${failing}` },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(
      /henosis: HENOSIS_KEYS_SECRET_COMMAND \(.+\) did not give the secret: it ended with status 7\. The server does not start/,
    );
    expect(`${out.stdout}${out.stderr}`).not.toContain("half-a-secret");
    // Nothing was left listening.
    const taken = await fetch(`http://127.0.0.1:${port}/health`).then(
      () => true,
      () => false,
    );
    expect(taken).toBe(false);
    // The same for a file that is not there.
    const missing = spawnSync(
      process.execPath,
      [CLI, "serve", "--port", String(port), "--dir", root],
      {
        env: { ...cleanEnv(), HENOSIS_KEYS_SECRET_FILE: join(root, "nope") },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    expect(missing.status).toBe(2);
    expect(missing.stderr).toMatch(
      /HENOSIS_KEYS_SECRET_FILE names .*nope, which could not be read/,
    );
  });

  it("with HENOSIS_KEYS_SECRET_REQUIRED, a database server with no secret says so and ends; a mounted file is enough", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-keys-"));
    roots.push(root);
    const port = await freePort();
    // The database is never reached: the secret is read before the port opens or a store is.
    const args = [
      CLI,
      "serve",
      "--port",
      String(port),
      "--dir",
      root,
      "--store",
      "postgres",
      "--database-url",
      "postgres://nobody@127.0.0.1:1/none",
    ];
    const none = spawnSync(process.execPath, args, {
      env: { ...cleanEnv(), HENOSIS_KEYS_SECRET_REQUIRED: "1" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(none.status).toBe(2);
    expect(none.stderr).toContain(
      "henosis: HENOSIS_KEYS_SECRET_REQUIRED is set and there is no sealing secret. Set HENOSIS_KEYS_SECRET, or HENOSIS_KEYS_SECRET_FILE to a file that holds it, or HENOSIS_KEYS_SECRET_COMMAND to a command that prints it.",
    );
    // The empty stand-in deploy/compose.yaml mounts when no file was named is not a secret.
    const empty = join(root, "no-keys-secret");
    writeFileSync(empty, "");
    const standIn = spawnSync(process.execPath, args, {
      env: { ...cleanEnv(), HENOSIS_KEYS_SECRET_REQUIRED: "1", HENOSIS_KEYS_SECRET_FILE: empty },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(standIn.status).toBe(2);
    expect(standIn.stderr).toMatch(/gave a secret of 0 characters\. It must be at least 16\./);
    // The file form alone satisfies it: a folder store starts and says where the secret is from.
    const held = join(root, "keys.secret.mounted");
    writeFileSync(held, `${NEW}\n`);
    const ok = await serve(join(root, "store"), {
      HENOSIS_KEYS_SECRET_REQUIRED: "1",
      HENOSIS_KEYS_SECRET_FILE: held,
    });
    const health = (await (await fetch(`${ok.base}/api/health`)).json()) as {
      sealing?: { source: string };
    };
    expect(health.sealing?.source).toBe("file");
  });

  it("seals a workspace's key again under a new secret beside a running server, with no downtime", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-keys-"));
    roots.push(root);
    const store = join(root, "store");
    // A server on the old secret; a workspace connects its key.
    const first = await serve(store, { HENOSIS_KEYS_SECRET: OLD });
    const post = async (method: string, path: string, body: unknown) =>
      fetch(`${first.base}${path}?user=ana`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("POST", "/api/workspaces", { name: "Acme" })).status).toBe(201);
    expect((await post("PUT", "/api/workspaces/acme/model", { key: KEY })).status).toBe(200);
    expect(await health(first.base)).toEqual({
      source: "env",
      previous: false,
      pending: 0,
      unreadable: 0,
    });
    first.child.kill("SIGTERM");
    await until(() => first.child.exitCode !== null || first.child.signalCode !== null, 10_000);

    // The new secret comes from a mounted file; the old one is accepted for opening.
    const file = join(root, "sealing-secret");
    writeFileSync(file, `${NEW}\n`, { mode: 0o600 });
    const env = { HENOSIS_KEYS_SECRET_FILE: file, HENOSIS_KEYS_SECRET_PREVIOUS: OLD };
    const second = await serve(store, env);
    expect(await health(second.base)).toEqual({
      source: "file",
      previous: true,
      pending: 1,
      unreadable: 0,
    });
    const model = (await (
      await fetch(`${second.base}/api/workspaces/acme/model?user=ana`)
    ).json()) as { model: { status: string; last4: string } };
    expect(model.model).toMatchObject({ status: "ok", last4: "aaaa" });

    const run = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, "keys", ...args, "--dir", store], {
        env: { ...cleanEnv(), ...env },
        encoding: "utf8",
        timeout: 40_000,
      });
    const dry = run("rotate", "--dry-run");
    expect(dry.status).toBe(0);
    expect(dry.stdout).toMatch(/^Dry run, nothing written\./);
    expect(dry.stdout).toMatch(
      /1 sealed secret opens only under the previous secret and would be sealed again, in 1 workspace\./,
    );
    expect((await health(second.base)).pending).toBe(1);

    const done = run("rotate");
    expect(done.status).toBe(0);
    expect(done.stdout).toMatch(
      /Sealed again under the current secret: 1, in 1 workspace\. Already under it: 0\./,
    );
    expect(done.stdout).toMatch(/HENOSIS_KEYS_SECRET_PREVIOUS can be taken out/);
    expect(`${done.stdout}${done.stderr}`).not.toContain(NEW);
    expect(await until(async () => (await health(second.base)).pending === 0, 8000)).toBe(true);
    // Asked again: nothing is left to do.
    expect(run("rotate").stdout).toMatch(
      /Sealed again under the current secret: 0, in 0 workspaces\. Already under it: 1\./,
    );
    expect(run("nonsense").status).toBe(2);
  }, 90_000);
});
