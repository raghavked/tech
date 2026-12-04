/**
 * The secret that seals model keys and connector credentials (packages/server/src/keys.ts,
 * sealing.ts): where it may come from (the environment, a file, a command), that a server
 * whose file or command fails does not start and never prints the secret, and changing it
 * without downtime: the previous secret still opens while a rotation seals everything again.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTools, ScriptedModel } from "@henosis/runner";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rotateSealedSecrets, SECRETS_DOC, sealedSecretCounts } from "../src/connectors.js";
import { KEYS_DOC, KeyVault, keysSecretsFrom, Sealer, splitCommand } from "../src/keys.js";
import {
  applyRotation,
  countRotation,
  KEYS_ROTATION_DOC,
  lastRotation,
  queueRotation,
} from "../src/sealing.js";
import { HenosisServer } from "../src/server.js";
import { FileStore } from "../src/store/index.js";

const OLD = "the-old-secret-of-enough-length";
const NEW = "the-new-secret-of-enough-length";
const KEY_A = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-aaaa";
const KEY_B = "sk-proj-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB-bbbb";
const NODE = process.execPath;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "henosis-sealing-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("where the sealing secret comes from", () => {
  it("reads it from the environment, a file or a command, and from one of them only", () => {
    expect(keysSecretsFrom({})).toEqual({ current: null, previous: null, source: "none" });
    expect(keysSecretsFrom({ HENOSIS_KEYS_SECRET: `  ${NEW}  ` })).toEqual({
      current: NEW,
      previous: null,
      source: "env",
    });
    const file = join(root, "secret");
    writeFileSync(file, `${NEW}\n`);
    expect(keysSecretsFrom({ HENOSIS_KEYS_SECRET_FILE: file })).toEqual({
      current: NEW,
      previous: null,
      source: "file",
    });
    const ran: string[][] = [];
    const run = (words: string[]) => {
      ran.push(words);
      return `${NEW}\n`;
    };
    expect(
      keysSecretsFrom(
        { HENOSIS_KEYS_SECRET_COMMAND: "vault kv get -field=value 'secret/henosis keys'" },
        null,
        run,
      ),
    ).toEqual({ current: NEW, previous: null, source: "command" });
    expect(ran).toEqual([["vault", "kv", "get", "-field=value", "secret/henosis keys"]]);
    expect(() =>
      keysSecretsFrom({ HENOSIS_KEYS_SECRET: NEW, HENOSIS_KEYS_SECRET_FILE: file }),
    ).toThrow(/HENOSIS_KEYS_SECRET and HENOSIS_KEYS_SECRET_FILE are both set/);
    // A folder store keeps its own when the environment names none.
    const local = keysSecretsFrom({}, root);
    expect(local.source).toBe("local");
    expect(local.current).toHaveLength(64);
    expect(keysSecretsFrom({}, root).current).toBe(local.current);
  });

  it("takes the previous secret the same three ways, and the same secret twice is no previous one", () => {
    const file = join(root, "old");
    writeFileSync(file, OLD);
    expect(
      keysSecretsFrom({ HENOSIS_KEYS_SECRET: NEW, HENOSIS_KEYS_SECRET_PREVIOUS: OLD }),
    ).toMatchObject({ current: NEW, previous: OLD });
    expect(
      keysSecretsFrom({ HENOSIS_KEYS_SECRET: NEW, HENOSIS_KEYS_SECRET_PREVIOUS_FILE: file })
        .previous,
    ).toBe(OLD);
    expect(
      keysSecretsFrom(
        { HENOSIS_KEYS_SECRET: NEW, HENOSIS_KEYS_SECRET_PREVIOUS_COMMAND: "print-old" },
        null,
        () => OLD,
      ).previous,
    ).toBe(OLD);
    expect(
      keysSecretsFrom({ HENOSIS_KEYS_SECRET: NEW, HENOSIS_KEYS_SECRET_PREVIOUS: NEW }).previous,
    ).toBeNull();
    expect(() => keysSecretsFrom({ HENOSIS_KEYS_SECRET_PREVIOUS: OLD })).toThrow(
      /no current secret/,
    );
  });

  it("refuses, in a sentence that never holds the secret, a file it cannot read and a secret that is too short", () => {
    const missing = join(root, "nope");
    expect(() => keysSecretsFrom({ HENOSIS_KEYS_SECRET_FILE: missing })).toThrow(
      new RegExp(
        `HENOSIS_KEYS_SECRET_FILE names ${missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, which could not be read \\(ENOENT\\)\\. The server does not start`,
      ),
    );
    const short = join(root, "short");
    writeFileSync(short, "tooshort-secret");
    let said = "";
    try {
      keysSecretsFrom({ HENOSIS_KEYS_SECRET_FILE: short });
    } catch (err) {
      said = (err as Error).message;
    }
    expect(said).toMatch(/gave a secret of 15 characters\. It must be at least 16/);
    expect(said).not.toContain("tooshort-secret");
    expect(() => keysSecretsFrom({ HENOSIS_KEYS_SECRET: "short" })).toThrow(/at least 16/);
  });

  it("runs the command without a shell, with a timeout, and says how it failed without what it printed", () => {
    // Really run: node prints what it was given as one argument. A shell would have expanded it.
    const literal = "$(echo pwned); echo $HOME `id`";
    const printed = keysSecretsFrom({
      HENOSIS_KEYS_SECRET_COMMAND: JSON.stringify([
        NODE,
        "-e",
        "process.stdout.write(process.argv[1])",
        literal,
      ]),
    });
    expect(printed).toEqual({ current: literal, previous: null, source: "command" });
    // The same through the quoting of a plain line.
    const script = join(root, "print.js");
    writeFileSync(script, "process.stdout.write(process.argv[2] + '\\n')");
    expect(
      keysSecretsFrom({ HENOSIS_KEYS_SECRET_COMMAND: `"${NODE}" ${script} '${literal}'` }).current,
    ).toBe(literal);

    // It fails: the status is said, and neither its output nor its arguments are.
    const failing = join(root, "fail.js");
    writeFileSync(
      failing,
      "process.stdout.write('leaked-secret-on-stdout'); process.stderr.write('leaked-on-stderr'); process.exit(3)",
    );
    let said = "";
    try {
      keysSecretsFrom({
        HENOSIS_KEYS_SECRET_COMMAND: `${NODE} ${failing} --token hunter2-argument`,
      });
    } catch (err) {
      said = (err as Error).message;
    }
    expect(said).toMatch(
      /HENOSIS_KEYS_SECRET_COMMAND \(.*\) did not give the secret: it ended with status 3\. The server does not start/,
    );
    expect(said).not.toMatch(/leaked|hunter2/);

    // It hangs: it is ended at the timeout and the server does not start.
    const hang = join(root, "hang.js");
    writeFileSync(hang, "setTimeout(() => {}, 60000)");
    const began = Date.now();
    expect(() =>
      keysSecretsFrom({
        HENOSIS_KEYS_SECRET_COMMAND: `${NODE} ${hang}`,
        HENOSIS_KEYS_SECRET_COMMAND_TIMEOUT: "1",
      }),
    ).toThrow(/did not finish in 1 seconds/);
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(() => keysSecretsFrom({ HENOSIS_KEYS_SECRET_COMMAND: "/no/such/program --x" })).toThrow(
      /the program was not found/,
    );
    // A file that is there but may not be run.
    const locked = join(root, "locked.sh");
    writeFileSync(locked, "#!/bin/sh\necho nope\n");
    chmodSync(locked, 0o600);
    expect(() => keysSecretsFrom({ HENOSIS_KEYS_SECRET_COMMAND: locked })).toThrow(
      /did not give the secret/,
    );
  });

  it("splits a command into words with no expansion", () => {
    expect(splitCommand("aws secretsmanager get-secret-value --secret-id henosis/keys")).toEqual([
      "aws",
      "secretsmanager",
      "get-secret-value",
      "--secret-id",
      "henosis/keys",
    ]);
    expect(splitCommand(`gcloud secrets "versions access" 'la test' a\\ b ''`)).toEqual([
      "gcloud",
      "secrets",
      "versions access",
      "la test",
      "a b",
      "",
    ]);
    expect(splitCommand("echo $HOME | cat > /tmp/x; ls *")).toEqual([
      "echo",
      "$HOME",
      "|",
      "cat",
      ">",
      "/tmp/x;",
      "ls",
      "*",
    ]);
    expect(splitCommand('["op", "read", "op://vault/henosis/secret"]')).toEqual([
      "op",
      "read",
      "op://vault/henosis/secret",
    ]);
    expect(() => splitCommand("echo 'open")).toThrow(/not closed/);
    expect(() => splitCommand("   ")).toThrow(/empty/);
    expect(() => splitCommand("[1, 2]")).toThrow(/array of strings/);
  });
});

describe("changing the sealing secret", () => {
  it("opens under the previous secret, counts what is still under it, and seals it again once", () => {
    const store = new FileStore(root);
    const before = new KeyVault(store, OLD);
    before.set("acme", KEY_A, { userId: "ana", at: "2026-11-24T10:00:00.000Z", model: "m-1" });
    before.set("acme", KEY_B, { userId: "ana" }, "openai");
    before.set("beta", KEY_B, { userId: "bo" });
    before.mark("beta", "refused", "2026-11-25T10:00:00.000Z");

    // The new secret alone: nothing opens, and each key says it has to be connected again.
    const alone = new KeyVault(new FileStore(root), NEW);
    expect(alone.key("acme")).toBeNull();
    expect(alone.describe("acme").status).toBe("unreadable");
    expect(alone.sealing()).toEqual({ current: 0, previous: 0, unreadable: 3 });

    // The new secret with the old one as the previous: everything opens, nothing is rewritten.
    const sealedBefore = readFileSync(join(root, `${KEYS_DOC}.json`), "utf8");
    const both = new KeyVault(new FileStore(root), NEW, OLD);
    expect(both.key("acme")).toBe(KEY_A);
    expect(both.key("acme", "openai")).toBe(KEY_B);
    expect(both.describe("acme").status).toBe("ok");
    expect(both.sealing()).toEqual({ current: 0, previous: 3, unreadable: 0 });
    expect(both.sealing("acme")).toEqual({ current: 0, previous: 2, unreadable: 0 });
    // A dry run counts and writes nothing.
    expect([...both.rotate(true)]).toEqual([
      ["acme", { current: 0, previous: 2, unreadable: 0, rotated: 0 }],
      ["beta", { current: 0, previous: 1, unreadable: 0, rotated: 0 }],
    ]);
    expect(readFileSync(join(root, `${KEYS_DOC}.json`), "utf8")).toBe(sealedBefore);
    // A key connected meanwhile is sealed under the current secret.
    both.set("gamma", KEY_A, { userId: "cy" });
    expect(both.sealing()).toEqual({ current: 1, previous: 3, unreadable: 0 });

    const done = both.rotate();
    expect(done.get("acme")).toEqual({ current: 0, previous: 0, unreadable: 0, rotated: 2 });
    expect(done.get("beta")?.rotated).toBe(1);
    expect(done.get("gamma")).toEqual({ current: 1, previous: 0, unreadable: 0, rotated: 0 });
    expect(both.sealing()).toEqual({ current: 4, previous: 0, unreadable: 0 });
    // What each key says of itself is kept.
    expect(both.describe("acme")).toMatchObject({
      last4: "aaaa",
      addedBy: "ana",
      addedAt: "2026-11-24T10:00:00.000Z",
      model: "m-1",
      status: "ok",
    });
    expect(both.describe("beta")).toMatchObject({
      status: "refused",
      checkedAt: "2026-11-25T10:00:00.000Z",
    });
    // Again: nothing left to do, and nothing written.
    const sealedAfter = readFileSync(join(root, `${KEYS_DOC}.json`), "utf8");
    expect([...both.rotate().values()].reduce((n, c) => n + c.rotated, 0)).toBe(0);
    expect(readFileSync(join(root, `${KEYS_DOC}.json`), "utf8")).toBe(sealedAfter);
    expect(sealedAfter).not.toContain(KEY_A);
    // The old secret can go: the new one alone opens everything, and the old one nothing.
    const after = new KeyVault(new FileStore(root), NEW);
    expect(after.key("acme")).toBe(KEY_A);
    expect(after.key("beta")).toBe(KEY_B);
    expect(new KeyVault(new FileStore(root), OLD).key("acme")).toBeNull();
  });

  it("seals connector credentials again the same way, and a workspace's secret still does not open as another's", () => {
    const store = new FileStore(root);
    const old = new Sealer(OLD);
    store.writeDoc(SECRETS_DOC, {
      orgs: {
        acme: {
          c1: old.seal("connector:acme", "connector:acme:c1", "token-one"),
          c2: old.seal("connector:acme", "connector:acme:c2", "token-two"),
        },
        beta: { c1: old.seal("connector:beta", "connector:beta:c1", "token-three") },
      },
    });
    const both = new Sealer(NEW, OLD);
    expect(sealedSecretCounts(store, both)).toEqual({ current: 0, previous: 3, unreadable: 0 });
    expect(sealedSecretCounts(store, both, "beta")).toEqual({
      current: 0,
      previous: 1,
      unreadable: 0,
    });
    expect(rotateSealedSecrets(store, both, NEW, true).get("acme")?.previous).toBe(2);
    expect(sealedSecretCounts(store, both).previous).toBe(3);
    expect(rotateSealedSecrets(store, both, NEW).get("acme")?.rotated).toBe(2);
    expect(sealedSecretCounts(store, new Sealer(NEW))).toEqual({
      current: 3,
      previous: 0,
      unreadable: 0,
    });
    const doc = store.readDoc(SECRETS_DOC) as {
      orgs: Record<string, Record<string, Parameters<Sealer["open"]>[2]>>;
    };
    const now = new Sealer(NEW);
    expect(now.open("connector:acme", "connector:acme:c1", doc.orgs.acme?.c1 as never)?.value).toBe(
      "token-one",
    );
    // Bound to its workspace and its connector, as before.
    expect(now.open("connector:beta", "connector:beta:c1", doc.orgs.acme?.c1 as never)).toBeNull();
    expect(now.open("connector:acme", "connector:acme:c2", doc.orgs.acme?.c1 as never)).toBeNull();
  });

  it("a key sealed before secrets had ids still opens and is counted", () => {
    const store = new FileStore(root);
    new KeyVault(store, OLD).set("acme", KEY_A, { userId: "ana" });
    const doc = store.readDoc(KEYS_DOC) as {
      orgs: Record<string, Record<string, { kid?: string }>>;
    };
    delete doc.orgs.acme?.anthropic?.kid;
    store.writeDoc(KEYS_DOC, doc);
    expect(new KeyVault(new FileStore(root), OLD).key("acme")).toBe(KEY_A);
    const both = new KeyVault(new FileStore(root), NEW, OLD);
    expect(both.sealing()).toEqual({ current: 0, previous: 1, unreadable: 0 });
    both.rotate();
    expect(new KeyVault(new FileStore(root), NEW).key("acme")).toBe(KEY_A);
  });
});

describe("henosis keys rotate beside a running server", () => {
  const serverOn = (dir: string, secrets: { current: string; previous?: string }) =>
    new HenosisServer({
      root: dir,
      model: new ScriptedModel(),
      tools: defaultTools(),
      tenancy: "workspaces",
      keysSecret: secrets.current,
      keysSecretPrevious: secrets.previous ?? null,
      keysSecretSource: "env",
    });
  const get = async (base: string, path: string, user?: string) => {
    const res = await fetch(`${base}${path}${user ? `?user=${user}` : ""}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const seed = async (): Promise<void> => {
    const first = serverOn(root, { current: OLD });
    const base = `http://127.0.0.1:${await first.listen(0)}`;
    for (const [name, who] of [
      ["Acme", "ada"],
      ["Globex", "gus"],
    ]) {
      const res = await fetch(`${base}/api/workspaces?user=${who}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      expect(res.status).toBe(201);
    }
    first.vault.set("acme", KEY_A, { userId: "ada" });
    first.vault.set("acme", KEY_B, { userId: "ada" }, "openai");
    first.vault.set("globex", KEY_B, { userId: "gus" });
    const old = new Sealer(OLD);
    first.store.writeDoc(SECRETS_DOC, {
      orgs: { acme: { c1: old.seal("connector:acme", "connector:acme:c1", "a-connector-token") } },
    });
    await first.close();
  };

  it("the health answer says what is still sealed under the previous secret, and a rotation brings it to none", async () => {
    await seed();
    const server = serverOn(root, { current: NEW, previous: OLD });
    const base = `http://127.0.0.1:${await server.listen(0)}`;
    try {
      expect((await get(base, "/api/health")).body.sealing).toEqual({
        source: "env",
        previous: true,
        pending: 4,
        unreadable: 0,
      });
      // Everything still opens: no workspace is asked to connect its key again.
      expect(server.vault.key("acme")).toBe(KEY_A);
      // An admin reads their own workspace's part in Settings; nobody else does.
      const mine = await get(base, "/api/workspaces/acme/sealing", "ada");
      expect(mine.body.sealing).toMatchObject({
        configured: true,
        source: "env",
        previous: true,
        counts: { current: 0, previous: 3, unreadable: 0 },
        last: null,
      });
      expect((await get(base, "/api/workspaces/acme/sealing", "gus")).status).toBe(404);
      expect((await get(base, "/api/workspaces/acme/sealing")).status).toBe(401);

      // The command's dry run, with the same secrets, counts and writes nothing.
      const beside = new FileStore(root);
      expect(countRotation(beside, { current: NEW, previous: OLD, source: "env" })).toEqual({
        current: 0,
        previous: 4,
        unreadable: 0,
        rotated: 0,
        workspaces: 2,
      });
      expect(beside.readDoc(KEYS_ROTATION_DOC)).toBeNull();
      // The command itself leaves a request; the server carries it out within a few seconds.
      const id = queueRotation(beside);
      expect(queueRotation(beside)).toBe(id);
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && lastRotation(beside)?.id !== id) {
        await get(base, "/api/health");
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(lastRotation(beside)).toMatchObject({
        id,
        count: { rotated: 4, current: 0, unreadable: 0, workspaces: 2 },
      });
      expect((await get(base, "/api/health")).body.sealing).toMatchObject({ pending: 0 });
      const after = await get(base, "/api/workspaces/acme/sealing", "ada");
      expect(after.body.sealing).toMatchObject({ counts: { current: 3, previous: 0 } });
      expect((after.body.sealing as { last: { rotated: number } }).last.rotated).toBe(4);
      // Audited in each workspace that had something, by the operator, with no secret in the row.
      for (const org of ["acme", "globex"]) {
        const rows = server.governance
          .allRows(org)
          .filter((r) => r.outcome === "sealing key rotated");
        expect(rows).toHaveLength(1);
        expect(rows[0]?.agent).toBe("Operator");
        expect(rows[0]?.note).toMatch(org === "acme" ? /^3 sealed secrets/ : /^1 sealed secret /);
      }
      // Asking again is safe: nothing is left to do, and no second audit row is written.
      const again = queueRotation(beside);
      expect(again).not.toBe(id);
      expect(
        applyRotation({
          store: server.store,
          vault: server.vault,
          connectors: server.connectors,
          audit: () => {
            throw new Error("nothing was rotated, so nothing is audited");
          },
        }),
      ).toMatchObject({ rotated: 0, current: 4 });
    } finally {
      await server.close();
    }
    // The old secret is taken out: the new one alone opens everything.
    const last = serverOn(root, { current: NEW });
    try {
      expect(last.vault.key("acme")).toBe(KEY_A);
      expect(last.vault.key("globex")).toBe(KEY_B);
      expect(last.describe().sealing).toEqual({
        source: "env",
        previous: false,
        pending: 0,
        unreadable: 0,
      });
    } finally {
      await last.close();
    }
  }, 30_000);

  it("a request left while no server ran is carried out when one starts", async () => {
    await seed();
    queueRotation(new FileStore(root));
    const server = serverOn(root, { current: NEW, previous: OLD });
    try {
      expect(server.describe().sealing.pending).toBe(0);
      expect(lastRotation(server.store)?.count.rotated).toBe(4);
    } finally {
      await server.close();
    }
  });
});
