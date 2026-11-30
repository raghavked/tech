/**
 * The workspace firewall (src/egress.ts): how addresses are classified, how entries are read,
 * and what the gate does with a URL, its DNS answers and its redirects. Nothing here leaves
 * the machine: names resolve through a stub and "public" addresses are dialled to a server
 * this file starts on 127.0.0.1.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyAddress,
  Egress,
  type EgressPolicy,
  EgressRefused,
  hostsReachedBefore,
  matchPolicy,
  normalizeEgressPolicy,
  parseHostEntry,
  type ResolvedAddress,
} from "../src/egress.js";

const PUBLIC = "93.184.216.34";
const PUBLIC_6 = "2606:2800:220:1:248:1893:25c8:1946";

describe("classifyAddress", () => {
  it("reads IPv4 ranges that are not the public internet", () => {
    const cases: Record<string, string> = {
      "127.0.0.1": "loopback",
      "127.255.255.254": "loopback",
      "10.0.0.1": "private",
      "172.16.0.1": "private",
      "172.31.255.255": "private",
      "192.168.1.1": "private",
      "169.254.1.1": "link-local",
      "169.254.169.254": "metadata",
      "169.254.170.2": "metadata",
      "100.100.100.200": "metadata",
      "100.64.0.1": "cgnat",
      "100.127.255.255": "cgnat",
      "0.0.0.0": "unspecified",
      "0.1.2.3": "unspecified",
      "224.0.0.1": "multicast",
      "255.255.255.255": "reserved",
      "240.0.0.1": "reserved",
      "192.0.2.10": "reserved",
      "198.18.0.1": "reserved",
      "198.51.100.7": "reserved",
      "203.0.113.7": "reserved",
      "192.0.0.8": "reserved",
    };
    for (const [ip, kind] of Object.entries(cases))
      expect([ip, classifyAddress(ip)]).toEqual([ip, kind]);
  });

  it("keeps the neighbours of each range public", () => {
    for (const ip of [
      PUBLIC,
      "8.8.8.8",
      "172.15.255.255",
      "172.32.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "169.253.255.255",
      "192.167.255.255",
      "11.0.0.1",
      "126.255.255.255",
      "128.0.0.1",
      "223.255.255.255",
    ])
      expect([ip, classifyAddress(ip)]).toEqual([ip, "public"]);
  });

  it("reads IPv6 in every spelling, and the IPv4 address inside the forms that carry one", () => {
    const cases: Record<string, string> = {
      "::1": "loopback",
      "0:0:0:0:0:0:0:1": "loopback",
      "0000:0000:0000:0000:0000:0000:0000:0001": "loopback",
      "::": "unspecified",
      // IPv4-mapped, dotted and hex.
      "::ffff:127.0.0.1": "loopback",
      "::ffff:7f00:1": "loopback",
      "0:0:0:0:0:ffff:7f00:0001": "loopback",
      "::ffff:10.0.0.1": "private",
      "::ffff:a00:1": "private",
      "::ffff:169.254.169.254": "metadata",
      "::ffff:a9fe:a9fe": "metadata",
      "::FFFF:C0A8:0101": "private",
      "::ffff:8.8.8.8": "public",
      // IPv4-compatible and the rest of ::/8.
      "::7f00:1": "reserved",
      "::127.0.0.1": "reserved",
      // NAT64 and 6to4 carry an IPv4 address.
      "64:ff9b::7f00:1": "loopback",
      "64:ff9b::10.0.0.1": "private",
      "64:ff9b::808:808": "public",
      "64:ff9b:1::1": "reserved",
      "2002:7f00:1::1": "loopback",
      "2002:a00:1::": "private",
      "2002:a9fe:a9fe::": "metadata",
      "2002:808:808::1": "public",
      // Teredo, documentation.
      "2001:0:4136:e378:8000:63bf:3fff:fdd2": "reserved",
      "2001:db8::1": "reserved",
      // Unique local, link-local, site-local, multicast.
      "fc00::1": "private",
      "fd12:3456:789a::1": "private",
      "fd00:ec2::254": "metadata",
      "fe80::1": "link-local",
      "fe80::1%eth0": "link-local",
      "febf::1": "link-local",
      "fec0::1": "private",
      "ff02::1": "multicast",
      // Outside 2000::/3.
      "4000::1": "reserved",
      "e000::1": "reserved",
    };
    for (const [ip, kind] of Object.entries(cases))
      expect([ip, classifyAddress(ip)]).toEqual([ip, kind]);
    expect(classifyAddress(PUBLIC_6)).toBe("public");
    expect(classifyAddress("[::1]")).toBe("loopback");
  });

  it("calls what it cannot read reserved, never public", () => {
    for (const junk of [
      "",
      "example.com",
      "1.2.3",
      "1.2.3.4.5",
      "256.1.1.1",
      "::g",
      "1:2:3:4:5:6:7:8:9",
    ])
      expect([junk, classifyAddress(junk)]).toEqual([junk, "reserved"]);
  });
});

describe("parseHostEntry", () => {
  const ok = (raw: string, strict = false) => {
    const r = parseHostEntry(raw, { strict });
    if (!r.ok) throw new Error(`${raw}: ${r.error}`);
    return r.entry;
  };
  const no = (raw: unknown, strict = false) => {
    const r = parseHostEntry(raw, { strict });
    if (r.ok) throw new Error(`${String(raw)} was accepted as ${r.entry}`);
    return r.error;
  };

  it("keeps an entry in one spelling", () => {
    expect(ok("Example.COM")).toBe("example.com");
    expect(ok("  api.example.com.  ")).toBe("api.example.com");
    expect(ok("*.Example.com")).toBe("*.example.com");
    expect(ok("example.com:8443")).toBe("example.com:8443");
    expect(ok("*.example.com:8443")).toBe("*.example.com:8443");
    expect(ok("bücher.example")).toBe("xn--bcher-kva.example");
    expect(ok("203.0.113.7")).toBe("203.0.113.7");
    expect(ok("[2606:2800:220:1::1]:8443")).toBe("[2606:2800:220:1::1]:8443");
  });

  it("says what to type instead, one sentence per mistake", () => {
    expect(no("")).toBe("Type a host, like example.com.");
    expect(no(42)).toBe("Type a host, like example.com.");
    expect(no("https://example.com")).toMatch(/^Leave out the http:\/\/ part/);
    expect(no("example.com/path")).toMatch(/^An entry is a host only/);
    expect(no("user@example.com")).toMatch(/^An entry is a host only/);
    expect(no("exa mple.com")).toMatch(/^An entry is a host only/);
    expect(no("api.*.example.com")).toMatch(/^A star stands for subdomains/);
    expect(no("*")).toMatch(/^A star stands for subdomains|Type a host/);
    expect(no("*.com")).toBe(
      "*.com would allow every site that ends in .com. Name the site: *.example.com.",
    );
    expect(no("example.com:http")).toMatch(/^A port is a number after the host/);
    expect(no("example.com:0")).toBe("A port is a number from 1 to 65535.");
    expect(no("example.com:70000")).toBe("A port is a number from 1 to 65535.");
    expect(no("-bad-.example.com")).toMatch(/does not read as a host/);
    expect(no("exa_mple.com")).toMatch(/does not read as a host/);
    expect(no("*.10.0.0.1")).toBe("A star goes before a name, not an address.");
    expect(no("169.254.169.254")).toMatch(/cloud metadata address/);
    expect(no("x".repeat(300))).toBe("That is too long to be a host.");
    for (const e of ["", "https://x", "a/b", "*.com", "x:0"]) expect(no(e)).toMatch(/\.$/);
  });

  it("on a server of workspaces refuses an entry that could only name the server's own network", () => {
    expect(no("127.0.0.1", true)).toMatch(
      /127\.0\.0\.1 is a loopback address\. .* never reachable from a workspace\./,
    );
    expect(no("10.1.2.3:8080", true)).toMatch(/a private address/);
    expect(no("[::1]", true)).toMatch(/loopback/);
    expect(no("[fd00::1]", true)).toMatch(/private/);
    expect(no("localhost", true)).toMatch(/localhost is this server itself/);
    expect(no("db.localhost", true)).toMatch(/localhost/);
    // A server one organisation runs for itself may name its own network.
    expect(ok("127.0.0.1:4830")).toBe("127.0.0.1:4830");
    expect(ok("localhost:3000")).toBe("localhost:3000");
    expect(ok("[::1]:9000")).toBe("[::1]:9000");
  });

  it("normalises a stored policy and drops what does not parse", () => {
    expect(normalizeEgressPolicy(null)).toEqual({ mode: "allowlist", hosts: [] });
    expect(
      normalizeEgressPolicy({
        mode: "anything",
        hosts: ["Example.com", "example.com", "bad host", 7],
      }),
    ).toEqual({ mode: "allowlist", hosts: ["example.com"] });
    expect(normalizeEgressPolicy({ mode: "open", hosts: [] })).toEqual({ mode: "open", hosts: [] });
  });
});

describe("matchPolicy", () => {
  const list = (hosts: string[], mode: EgressPolicy["mode"] = "allowlist"): EgressPolicy => ({
    mode,
    hosts,
  });

  it("matches an exact host, and a star for subdomains only", () => {
    const p = list(["example.com", "*.docs.test"]);
    expect(matchPolicy(p, "example.com", 443, "https:").allowed).toBe(true);
    expect(matchPolicy(p, "example.com", 80, "http:").allowed).toBe(true);
    expect(matchPolicy(p, "www.example.com", 443, "https:").allowed).toBe(false);
    expect(matchPolicy(p, "notexample.com", 443, "https:").allowed).toBe(false);
    expect(matchPolicy(p, "example.com.evil.test", 443, "https:").allowed).toBe(false);
    expect(matchPolicy(p, "a.docs.test", 443, "https:")).toMatchObject({
      allowed: true,
      exact: false,
    });
    expect(matchPolicy(p, "a.b.docs.test", 443, "https:").allowed).toBe(true);
    expect(matchPolicy(p, "docs.test", 443, "https:").allowed).toBe(false);
    expect(matchPolicy(p, "evildocs.test", 443, "https:").allowed).toBe(false);
  });

  it("opens a port only for the entry that names it", () => {
    const p = list(["example.com", "api.example.com:8443"]);
    expect(matchPolicy(p, "example.com", 8443, "https:")).toMatchObject({
      allowed: false,
      otherPort: true,
    });
    expect(matchPolicy(p, "example.com", 80, "https:")).toMatchObject({ allowed: false });
    expect(matchPolicy(p, "api.example.com", 8443, "https:")).toMatchObject({
      allowed: true,
      exact: true,
    });
    expect(matchPolicy(p, "api.example.com", 443, "https:")).toMatchObject({
      allowed: false,
      otherPort: true,
    });
  });

  it("in open mode allows any host on the standard ports, and nothing exactly", () => {
    const p = list([], "open");
    expect(matchPolicy(p, "anything.test", 443, "https:")).toMatchObject({
      allowed: true,
      exact: false,
    });
    expect(matchPolicy(p, "anything.test", 80, "http:").allowed).toBe(true);
    expect(matchPolicy(p, "anything.test", 8080, "http:").allowed).toBe(false);
    expect(matchPolicy(p, "anything.test", 22, "https:").allowed).toBe(false);
  });
});

// ---- the gate against a server on this machine -------------------------------------------

interface Hit {
  method: string;
  url: string;
  host: string;
  headers: IncomingMessage["headers"];
  body: string;
}

describe("Egress", () => {
  let server: Server;
  let port = 0;
  const hits: Hit[] = [];
  /** What a name answers with in these tests. */
  const dns = new Map<string, ResolvedAddress[]>();
  const lookups: string[] = [];
  const dials: { address: string; port: number }[] = [];
  let respond: (req: IncomingMessage, res: ServerResponse, hit: Hit) => void = (_q, res) =>
    res.end("ok");

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const hit: Hit = {
          method: req.method ?? "",
          url: req.url ?? "",
          host: req.headers.host ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        hits.push(hit);
        respond(req, res, hit);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  /** A gate whose names resolve through `dns` and whose public addresses land on the test server. */
  function gate(policy: EgressPolicy, strict = true): Egress {
    return new Egress({
      policy: () => policy,
      strict,
      workspace: () => "Acme",
      resolve: async (host) => {
        lookups.push(host);
        const answers = dns.get(host);
        if (!answers) throw new Error("ENOTFOUND");
        return answers;
      },
      dial: (to) => {
        dials.push(to);
        return { address: "127.0.0.1", port };
      },
    });
  }
  const v4 = (address: string): ResolvedAddress => ({ address, family: 4 });
  const v6 = (address: string): ResolvedAddress => ({ address, family: 6 });
  const allow = (...hosts: string[]): EgressPolicy => ({ mode: "allowlist", hosts });
  const refusal = async (p: Promise<unknown>): Promise<EgressRefused> => {
    try {
      await p;
    } catch (err) {
      if (err instanceof EgressRefused) return err;
      throw new Error(
        `expected a refusal, got ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    throw new Error("expected a refusal, and the call went through");
  };
  const reset = () => {
    hits.length = 0;
    lookups.length = 0;
    dials.length = 0;
    dns.clear();
    respond = (_q, res) => res.end("ok");
  };

  it("an empty list reaches nothing, and the sentence says who can change that and where", async () => {
    reset();
    dns.set("example.com", [v4(PUBLIC)]);
    const r = await refusal(gate(allow()).request({ url: "https://example.com/pricing" }));
    expect(r.code).toBe("not_allowed");
    expect(r.host).toBe("example.com");
    expect(r.askable).toBe(true);
    expect(r.message).toBe(
      "example.com is not on Acme's allowed list. An admin can allow it in Settings, Workspace.",
    );
    // Refused before any lookup and before any connection.
    expect(lookups).toEqual([]);
    expect(hits).toEqual([]);
  });

  it("fetches an allowed host at the address it checked, with the name in the request", async () => {
    reset();
    dns.set("docs.example.com", [v4(PUBLIC), v6(PUBLIC_6)]);
    respond = (_q, res) => {
      res.setHeader("content-type", "text/plain");
      res.end("hello");
    };
    const res = await gate(allow("docs.example.com")).request({
      url: "http://docs.example.com/a?b=1",
    });
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe("hello");
    expect(res.url).toBe("http://docs.example.com/a?b=1");
    expect(res.hosts).toEqual(["docs.example.com"]);
    expect(res.truncated).toBe(false);
    // One lookup; the socket went to the first checked address; the Host header is the name.
    expect(lookups).toEqual(["docs.example.com"]);
    expect(dials).toEqual([{ address: PUBLIC, port: 80 }]);
    expect(hits[0]).toMatchObject({ method: "GET", url: "/a?b=1", host: "docs.example.com" });
  });

  it("refuses a name when ANY of its answers is inside, public ones beside it or not", async () => {
    const mixes: [string, ResolvedAddress[], RegExp][] = [
      [
        "mixed.example.com",
        [v4(PUBLIC), v4("10.0.0.5")],
        /resolves to a private address \(10\.0\.0\.5\)/,
      ],
      ["rebind.example.com", [v4("127.0.0.1"), v4(PUBLIC)], /a loopback address \(127\.0\.0\.1\)/],
      ["six.example.com", [v4(PUBLIC), v6("::1")], /a loopback address \(::1\)/],
      ["mapped.example.com", [v6("::ffff:10.1.2.3")], /a private address/],
      ["mappedhex.example.com", [v6("::ffff:a9fe:a9fe")], /a cloud metadata address/],
      ["ula.example.com", [v6("fd00::1234")], /a private address/],
      ["ll.example.com", [v6("fe80::1")], /a link-local address/],
      ["cgnat.example.com", [v4("100.64.1.1")], /a carrier-grade NAT address/],
      ["meta.example.com", [v4("169.254.169.254")], /a cloud metadata address/],
      ["zero.example.com", [v4("0.0.0.0")], /an unspecified address/],
      ["nat64.example.com", [v6("64:ff9b::a00:1")], /a private address/],
      ["sixto4.example.com", [v6("2002:7f00:1::1")], /a loopback address/],
    ];
    for (const [host, answers, sentence] of mixes) {
      reset();
      dns.set(host, answers);
      // On the list by name, by star and in open mode: none of them lets it through.
      for (const policy of [
        allow(host),
        allow("*.example.com"),
        { mode: "open", hosts: [] } as EgressPolicy,
      ]) {
        const r = await refusal(gate(policy).request({ url: `https://${host}/` }));
        expect([host, r.code]).toEqual([host, "address"]);
        expect(r.message).toMatch(sentence);
        expect(r.askable).toBe(false);
      }
      expect(hits).toEqual([]);
    }
  });

  it("refuses an inside address written as an address, in every spelling the URL parser reads", async () => {
    reset();
    const spellings = [
      "http://127.0.0.1/",
      "http://127.1/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://0x7f.0.0.1/",
      "http://0177.0.0.1/",
      "http://017700000001/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[0:0:0:0:0:ffff:a00:1]/",
      "http://10.0.0.1/",
      "http://192.168.0.1:8080/",
      "http://0/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fd00:ec2::254]/",
      "http://[fe80::1]/",
      "http://100.64.0.1/",
    ];
    for (const url of spellings) {
      // Even with the address itself on the list, and in open mode.
      const host = new URL(url).host;
      for (const policy of [
        { mode: "open", hosts: [] } as EgressPolicy,
        { mode: "allowlist", hosts: [host] } as EgressPolicy,
      ]) {
        const r = await refusal(gate(policy).request({ url }));
        expect([url, r.code]).toEqual([url, "address"]);
        expect(r.message).toMatch(/never reachable from (a workspace|an agent)\.$/);
      }
    }
    expect(lookups).toEqual([]);
    expect(hits).toEqual([]);
  });

  it("refuses other schemes, credentials in the address, and what is not an address", async () => {
    reset();
    const g = gate({ mode: "open", hosts: [] });
    expect((await refusal(g.request({ url: "file:///etc/passwd" }))).code).toBe("scheme");
    expect((await refusal(g.request({ url: "ftp://example.com/x" }))).code).toBe("scheme");
    expect((await refusal(g.request({ url: "gopher://example.com/" }))).message).toMatch(
      /Only http and https/,
    );
    const creds = await refusal(g.request({ url: "https://user:secret@example.com/" }));
    expect(creds.code).toBe("credentials");
    expect(creds.message).not.toContain("secret");
    expect((await refusal(g.request({ url: "https://token@example.com/" }))).code).toBe(
      "credentials",
    );
    expect((await refusal(g.request({ url: "not a url" }))).code).toBe("url");
    expect((await refusal(g.request({ url: "//example.com" }))).code).toBe("url");
    expect(hits).toEqual([]);
  });

  it("refuses an odd port unless an entry names it, in open mode too", async () => {
    reset();
    dns.set("example.com", [v4(PUBLIC)]);
    const open = await refusal(
      gate({ mode: "open", hosts: [] }).request({ url: "http://example.com:8080/" }),
    );
    expect(open.code).toBe("port");
    expect(open.host).toBe("example.com:8080");
    expect(open.message).toBe(
      "example.com is reachable, but not on port 8080. An admin can allow example.com:8080 in Settings, Workspace.",
    );
    const listed = await refusal(
      gate(allow("example.com")).request({ url: "https://example.com:8443/" }),
    );
    expect(listed.code).toBe("port");
    const unlisted = await refusal(gate(allow()).request({ url: "https://example.com:8443/" }));
    expect(unlisted.code).toBe("not_allowed");
    expect(unlisted.host).toBe("example.com:8443");
    // The entry that names the port opens that port and no other.
    const res = await gate(allow("example.com:8080")).request({ url: "http://example.com:8080/x" });
    expect(res.status).toBe(200);
    expect(dials.at(-1)).toEqual({ address: PUBLIC, port: 8080 });
    expect(
      (await refusal(gate(allow("example.com:8080")).request({ url: "http://example.com/" }))).code,
    ).toBe("port");
  });

  it("checks every redirect hop again: a redirect to an inside address is refused", async () => {
    reset();
    dns.set("docs.example.com", [v4(PUBLIC)]);
    dns.set("inside.example.com", [v4("10.0.0.7")]);
    const targets = [
      "http://127.0.0.1:8080/admin",
      "http://169.254.169.254/latest/meta-data/iam/",
      "http://[::ffff:10.0.0.1]/",
      "http://2130706433/",
      "http://inside.example.com/",
    ];
    for (const target of targets) {
      hits.length = 0;
      respond = (_q, res) => {
        res.statusCode = 302;
        res.setHeader("location", target);
        res.end();
      };
      const p = gate({ mode: "open", hosts: ["127.0.0.1:8080", "inside.example.com"] }).request({
        url: "http://docs.example.com/start",
      });
      const r = await refusal(p);
      expect([target, r.code]).toEqual([target, "address"]);
      // The first hop was made; the second never was. The caller can still say what was reached.
      expect(hits.length).toBe(1);
      expect(hostsReachedBefore(r)).toEqual(["docs.example.com"]);
    }
  });

  it("a redirect to a host that is not on the list is refused; one to an allowed host is followed", async () => {
    reset();
    dns.set("a.example.com", [v4(PUBLIC)]);
    dns.set("b.example.com", [v4("203.0.114.9")]);
    dns.set("evil.test", [v4("198.51.101.1")]);
    respond = (_q, res, hit) => {
      if (hit.host === "a.example.com" && hit.url === "/start") {
        res.statusCode = 301;
        res.setHeader("location", "https://evil.test/collect");
        return res.end();
      }
      res.end("final");
    };
    const r = await refusal(
      gate(allow("a.example.com")).request({ url: "http://a.example.com/start" }),
    );
    expect(r.code).toBe("not_allowed");
    expect(r.host).toBe("evil.test");
    expect(hits.map((h) => h.host)).toEqual(["a.example.com"]);

    hits.length = 0;
    dials.length = 0;
    respond = (_q, res, hit) => {
      if (hit.host === "a.example.com") {
        res.statusCode = 307;
        res.setHeader("location", "http://b.example.com/landed");
        return res.end();
      }
      res.end("landed");
    };
    const res = await gate(allow("a.example.com", "b.example.com")).request({
      url: "http://a.example.com/start",
      headers: { authorization: "Bearer t0ken", "x-trace": "1" },
    });
    expect(res.body.toString()).toBe("landed");
    expect(res.url).toBe("http://b.example.com/landed");
    expect(res.hosts).toEqual(["a.example.com", "b.example.com"]);
    // Each hop was dialled at its own checked address.
    expect(dials.map((d) => d.address)).toEqual([PUBLIC, "203.0.114.9"]);
    // A secret does not follow a redirect to another host; an ordinary header does.
    expect(hits[0]?.headers.authorization).toBe("Bearer t0ken");
    expect(hits[1]?.headers.authorization).toBeUndefined();
    expect(hits[1]?.headers["x-trace"]).toBe("1");
  });

  it("stops a redirect loop with a refusal", async () => {
    reset();
    dns.set("loop.example.com", [v4(PUBLIC)]);
    respond = (_q, res, hit) => {
      res.statusCode = 302;
      res.setHeader("location", `/again?${hit.url.length}`);
      res.end();
    };
    const r = await refusal(
      gate(allow("loop.example.com")).request({ url: "http://loop.example.com/", maxRedirects: 3 }),
    );
    expect(r.code).toBe("redirects");
    expect(r.message).toBe("loop.example.com redirected more than 3 times.");
    expect(hits.length).toBe(4);
  });

  it("never redirects a write: the 3xx is the answer and the body went to one host", async () => {
    reset();
    dns.set("hooks.example.com", [v4(PUBLIC)]);
    respond = (_q, res) => {
      res.statusCode = 307;
      res.setHeader("location", "http://127.0.0.1/steal");
      res.end();
    };
    const res = await gate(allow("hooks.example.com")).request({
      url: "http://hooks.example.com/in",
      method: "POST",
      headers: { "content-type": "application/json", host: "evil.test", "content-length": "1" },
      body: '{"a":1}',
    });
    expect(res.status).toBe(307);
    expect(res.headers.location).toBe("http://127.0.0.1/steal");
    expect(hits.length).toBe(1);
    // The gate writes Host and Content-Length itself, whatever the caller passed.
    expect(hits[0]).toMatchObject({ method: "POST", host: "hooks.example.com", body: '{"a":1}' });
    expect(hits[0]?.headers["content-length"]).toBe("7");
  });

  it("reads a response to the cap and no further, and unzips what is zipped", async () => {
    reset();
    dns.set("big.example.com", [v4(PUBLIC)]);
    respond = (_q, res, hit) => {
      if (hit.url === "/gz") {
        res.setHeader("content-encoding", "gzip");
        return res.end(gzipSync(Buffer.from("zipped text")));
      }
      res.end("x".repeat(50_000));
    };
    const g = gate(allow("big.example.com"));
    const res = await g.request({ url: "http://big.example.com/", maxBytes: 1000 });
    expect(res.body.length).toBe(1000);
    expect(res.truncated).toBe(true);
    const gz = await g.request({ url: "http://big.example.com/gz" });
    expect(gz.body.toString()).toBe("zipped text");
    expect(gz.truncated).toBe(false);
  });

  it("gives up on a host that does not answer in time", async () => {
    reset();
    dns.set("slow.example.com", [v4(PUBLIC)]);
    respond = () => {
      /* never answers */
    };
    await expect(
      gate(allow("slow.example.com")).request({ url: "http://slow.example.com/", timeoutMs: 150 }),
    ).rejects.toThrow("slow.example.com did not answer in time.");
  });

  it("a name that does not resolve is a failure, not a refusal", async () => {
    reset();
    const p = gate(allow("nowhere.example.com")).request({ url: "http://nowhere.example.com/" });
    await expect(p).rejects.toThrow("nowhere.example.com could not be found.");
    await expect(p).rejects.not.toBeInstanceOf(EgressRefused);
  });

  it("check answers the address a caller must connect to", async () => {
    reset();
    dns.set("api.example.com", [v6(PUBLIC_6), v4(PUBLIC)]);
    const c = await gate(allow("api.example.com")).check("https://API.example.com./v1");
    expect(c).toMatchObject({ host: "api.example.com", port: 443, address: PUBLIC_6, family: 6 });
  });

  describe("on a server one organisation runs for itself", () => {
    it("an inside address is reachable only through an exact entry, never through open or a star", async () => {
      reset();
      dns.set("wiki.corp.example", [v4("10.2.0.9")]);
      const url = "http://wiki.corp.example/page";
      const open = await refusal(gate({ mode: "open", hosts: [] }, false).request({ url }));
      expect(open.code).toBe("not_allowed");
      expect(open.askable).toBe(true);
      expect(open.host).toBe("wiki.corp.example");
      expect(open.message).toMatch(
        /resolves to a private address \(10\.2\.0\.9\)\. An address inside the network is reachable only when an admin names the host on Acme's allowed list/,
      );
      expect((await refusal(gate(allow("*.corp.example"), false).request({ url }))).code).toBe(
        "not_allowed",
      );
      const res = await gate(allow("wiki.corp.example"), false).request({ url });
      expect(res.status).toBe(200);
      // The loopback server of a test, by address and port.
      const literal = await gate(allow(`127.0.0.1:${port}`), false).request({
        url: `http://127.0.0.1:${port}/x`,
      });
      expect(literal.status).toBe(200);
      // The address without the port does not open the port: the entry to add names both.
      const other = await refusal(
        gate(allow("127.0.0.1"), false).request({ url: `http://127.0.0.1:${port}/x` }),
      );
      expect([other.code, other.host]).toEqual(["not_allowed", `127.0.0.1:${port}`]);
    });

    it("a cloud metadata address is refused there too, list or no list", async () => {
      reset();
      dns.set("meta.corp.example", [v4("169.254.169.254")]);
      for (const policy of [
        { mode: "open", hosts: [] } as EgressPolicy,
        allow("meta.corp.example"),
      ]) {
        const byName = await refusal(
          gate(policy, false).request({ url: "http://meta.corp.example/" }),
        );
        expect(byName.code).toBe("address");
        expect(byName.message).toMatch(
          /Cloud metadata addresses are never reachable from an agent\.$/,
        );
        const literal = await refusal(
          gate(policy, false).request({ url: "http://169.254.169.254/latest/" }),
        );
        expect(literal.code).toBe("address");
      }
      // A redirect to it is refused as well.
      dns.set("docs.corp.example", [v4("10.2.0.10")]);
      respond = (_q, res) => {
        res.statusCode = 302;
        res.setHeader("location", "http://169.254.169.254/latest/meta-data/");
        res.end();
      };
      const hop = await refusal(
        gate(allow("docs.corp.example"), false).request({ url: "http://docs.corp.example/" }),
      );
      expect(hop.code).toBe("address");
    });
  });

  it("reads the policy on every call, so a change applies to the next one", async () => {
    reset();
    dns.set("late.example.com", [v4(PUBLIC)]);
    const policy: EgressPolicy = { mode: "allowlist", hosts: [] };
    const g = gate(policy);
    expect((await refusal(g.request({ url: "http://late.example.com/" }))).code).toBe(
      "not_allowed",
    );
    policy.hosts.push("late.example.com");
    expect((await g.request({ url: "http://late.example.com/" })).status).toBe(200);
    policy.hosts.length = 0;
    expect((await refusal(g.request({ url: "http://late.example.com/" }))).code).toBe(
      "not_allowed",
    );
  });
});
