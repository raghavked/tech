/**
 * `henosis workspace admin` beside a running `henosis serve`, and the server options the
 * environment sets for a company's size: limits and the operator's metrics token. Runs the
 * built CLI (`pnpm typecheck` or `pnpm build` makes it).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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

const until = async (ok: () => boolean | Promise<boolean>, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await ok()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

describe("henosis workspace admin", () => {
  const children: ChildProcess[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  it("makes a member an admin beside a running server, and says what is wrong when it cannot", async () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-wsadmin-"));
    roots.push(root);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [CLI, "serve", "--port", String(port), "--dir", root], {
      env: {
        ...process.env,
        HENOSIS_OFFLINE: "1",
        HENOSIS_TENANCY: "workspaces",
        HENOSIS_MAX_TEAMS: "2",
        HENOSIS_METRICS_TOKEN: "scrape-0123456789abcdef",
      },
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
    const call = async (method: string, path: string, user: string, body?: unknown) => {
      const res = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}user=${user}`, {
        method,
        ...(body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
          : {}),
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as never };
    };
    // Ana makes Acme and brings Bo in as a member.
    expect((await call("POST", "/api/workspaces", "ana", { name: "Acme" })).status).toBe(201);
    const invite = await call("POST", "/api/workspaces/acme/invites", "ana", {});
    const token = (invite.body as { token: string }).token;
    expect((await call("POST", `/api/invites/${token}/accept`, "bo", {})).status).toBe(200);
    // The limit the environment set is the server's: a third team is refused with the variable named.
    expect(
      (await call("POST", "/api/workspaces/acme/teams", "ana", { name: "Payments" })).status,
    ).toBe(201);
    const full = await call("POST", "/api/workspaces/acme/teams", "ana", { name: "Growth" });
    expect(full.status).toBe(409);
    expect((full.body as { error: string }).error).toContain("holds 2 teams");
    // The operator's token reads the metrics; a workspace's admin does not.
    expect((await call("GET", "/api/metrics", "ana")).status).toBe(404);
    const scrape = await fetch(`${base}/api/metrics`, {
      headers: { authorization: "Bearer scrape-0123456789abcdef" },
    });
    expect(scrape.status).toBe(200);
    expect(await scrape.text()).toContain("henosis_http_requests_total");

    const run = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, "workspace", ...args, "--dir", root], {
        encoding: "utf8",
        env: { ...process.env, HENOSIS_TENANCY: "workspaces" },
      });
    // What cannot be done is said, with exit code 2, and nothing is left behind.
    const nowhere = run("admin", "nowhere", "bo");
    expect(nowhere.status).toBe(2);
    expect(nowhere.stderr).toContain("There is no workspace with the id nowhere.");
    const nobody = run("admin", "acme", "nobody");
    expect(nobody.status).toBe(2);
    expect(nobody.stderr).toContain("Nobody here has the id or the address nobody.");
    expect(run("admin", "acme").status).toBe(2);
    // The grant, made beside the server that is running.
    const made = run("admin", "acme", "bo");
    expect(made.stderr).toBe("");
    expect(made.status).toBe(0);
    expect(made.stdout).toContain("bo (bo) will be an admin of Acme.");
    expect(made.stdout).toContain("A running server applies it within a few seconds");
    // The running server takes it in: Bo is an admin, and the trail says by whose hand.
    const became = await until(async () => {
      const members = (await call("GET", "/api/workspaces/acme/members", "ana")).body as {
        members: { id: string; role: string }[];
      };
      return members.members.find((m) => m.id === "bo")?.role === "admin";
    }, 10_000);
    expect(became).toBe(true);
    const rows = (await call("GET", "/api/governance/acme/audit?agent=admin", "bo")).body as {
      rows: { outcome: string; agent: string; note: string }[];
    };
    expect(rows.rows.find((r) => r.outcome === "admin granted")).toMatchObject({
      agent: "Operator",
      note: "bo made an admin by whoever runs the server (henosis workspace admin)",
    });
    // Asked again, the command says so and changes nothing.
    const again = run("admin", "acme", "bo");
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("bo is already an admin of Acme. Nothing was changed.");
  }, 60_000);

  it("is in the help, with the variables a company's size is set by", () => {
    const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
    const text = `${help.stdout}${help.stderr}`;
    expect(text).toContain("workspace admin <workspace> <email or user id>");
    for (const name of [
      "HENOSIS_MAX_TEAMS",
      "HENOSIS_MAX_PROJECTS",
      "HENOSIS_MAX_INVITES",
      "HENOSIS_MAX_WORKSPACES_PER_PERSON",
      "HENOSIS_MAX_CONNECTORS",
      "HENOSIS_MAX_PERSONAL_CONNECTORS",
      "HENOSIS_MAX_COUNCIL_MEMBERS",
      "HENOSIS_METRICS_TOKEN",
      "HENOSIS_PRICES_FILE",
    ])
      expect(text, name).toContain(name);
  });
});
