/**
 * The workspace firewall: the one gate every outbound call of an agent's tool goes through
 * (docs/21_network_and_guard.md). It starts no process and reads nothing from the
 * environment: a policy, a resolver and a socket.
 *
 * THE API A TOOL OR A CONNECTOR CALLS
 *
 *   A tool never opens a socket, calls `fetch` or hands a URL to an SDK on its own. It asks
 *   the `Net` the runner put on its context:
 *
 *     async run(args, ctx) {
 *       if (!ctx.net) throw new Error(NO_NETWORK);
 *       const res = await ctx.net.request({
 *         url: "https://api.example.com/v1/items",
 *         method: "POST",                       // GET by default
 *         headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
 *         body: JSON.stringify(item),
 *       });
 *       return res.body.toString("utf8");       // res.status, res.url, res.headers, res.hosts
 *     }
 *
 *   `request` throws `EgressRefused` when the firewall says no. Let it leave `run`: the runner
 *   records the refusal in the session (the stream words the step as refused, the workspace's
 *   Network card lists it) and hands the model the sentence. A tool that needs only the
 *   verdict (it must pass the address to something that cannot go through `request`) calls
 *   `ctx.net.check(url)`, which answers the address the name resolved to and was checked at;
 *   connecting anywhere else than that address is outside the firewall.
 *
 * WHAT THE GATE DOES, IN ORDER, FOR THE URL AND AGAIN FOR EVERY REDIRECT HOP
 *
 *   1. The URL: http or https only, no user name or password in it.
 *   2. A host written as an address (in any spelling the URL parser accepts: `127.1`,
 *      `2130706433`, `0x7f.0.0.1`, `[::ffff:127.0.0.1]`) is classified at once.
 *   3. The policy: `{ mode: "allowlist" | "open", hosts }`. An entry is an exact host
 *      (`api.example.com`), every subdomain of one (`*.example.com`, which does not match
 *      `example.com` itself), or either with a port (`api.example.com:8443`). Without a port
 *      an entry means 80 and 443; any other port needs an entry that names it, in `open`
 *      mode too.
 *   4. The name is resolved, and EVERY address it answers with is classified. On a server of
 *      workspaces (`strict`) one answer that is loopback, private, link-local, CGNAT, cloud
 *      metadata or otherwise not a public unicast address refuses the call, whatever the list
 *      says. On a server one organisation runs for itself, a cloud metadata address is refused
 *      always, and any other non-public address is reachable only through an exact entry
 *      that names the host (never through `open` or a `*.` entry).
 *   5. The connection is made to the address that was checked (the socket is given the
 *      address, the request the name), so a second DNS answer cannot move it.
 *
 * A response is read up to `maxBytes` and within `timeoutMs`; the rest is dropped and
 * `truncated` says so. A write (anything but GET and HEAD) is never redirected: the 3xx is
 * the answer.
 */
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { EgressRefusalCode } from "@henosis/protocol";

export type EgressMode = "allowlist" | "open";

/** A workspace's network policy: the store document `policy`, field `egress`. */
export interface EgressPolicy {
  mode: EgressMode;
  hosts: string[];
}

/** Nothing is reachable until an admin allows a host. */
export const DEFAULT_EGRESS_POLICY: EgressPolicy = { mode: "allowlist", hosts: [] };

/** How many entries a list holds. */
export const MAX_EGRESS_HOSTS = 200;

/** What a tool is told when its session has no firewall to go through: nothing is reachable. */
export const NO_NETWORK = "This session has no network: nothing outside it can be reached.";

export type AddressClass =
  | "public"
  | "loopback"
  | "private"
  | "link-local"
  | "cgnat"
  | "metadata"
  | "unspecified"
  | "multicast"
  | "reserved";

/** The addresses cloud platforms serve instance credentials from. */
const METADATA_V4 = new Set(["169.254.169.254", "169.254.170.2", "100.100.100.200"]);

function v4Bytes(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function classifyV4(b: readonly number[]): AddressClass {
  const [a, c, d, e] = b as [number, number, number, number];
  if (METADATA_V4.has(`${a}.${c}.${d}.${e}`)) return "metadata";
  if (a === 0) return "unspecified";
  if (a === 10) return "private";
  if (a === 100 && c >= 64 && c <= 127) return "cgnat";
  if (a === 127) return "loopback";
  if (a === 169 && c === 254) return "link-local";
  if (a === 172 && c >= 16 && c <= 31) return "private";
  if (a === 192 && c === 168) return "private";
  // IETF protocol assignments, the documentation nets, 6to4 relays, benchmarking.
  if (a === 192 && c === 0 && (d === 0 || d === 2)) return "reserved";
  if (a === 192 && c === 88 && d === 99) return "reserved";
  if (a === 198 && (c === 18 || c === 19)) return "reserved";
  if (a === 198 && c === 51 && d === 100) return "reserved";
  if (a === 203 && c === 0 && d === 113) return "reserved";
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240) return "reserved";
  return "public";
}

/** The sixteen bytes of an IPv6 address in any textual form `net.isIP` accepts; null otherwise. */
function v6Bytes(raw: string): number[] | null {
  let ip = raw;
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  if (isIP(ip) !== 6) return null;
  // A dotted quad at the end stands for the last two groups.
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const q = v4Bytes(tail);
    if (!q) return null;
    const [q0, q1, q2, q3] = q as [number, number, number, number];
    ip = `${ip.slice(0, lastColon + 1)}${((q0 << 8) | q1).toString(16)}:${((q2 << 8) | q3).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const groups = (s: string) => (s ? s.split(":") : []);
  const head = groups(halves[0] ?? "");
  const rest = halves.length === 2 ? groups(halves[1] ?? "") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array<string>(fill).fill("0"), ...rest];
  if (all.length !== 8) return null;
  const out: number[] = [];
  for (const g of all) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    const n = Number.parseInt(g, 16);
    out.push(n >> 8, n & 0xff);
  }
  return out;
}

function classifyV6(b: readonly number[]): AddressClass {
  const at = (i: number) => b[i] ?? 0;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const embedded = (i: number) => classifyV4([at(i), at(i + 1), at(i + 2), at(i + 3)]);
  if (zero(0, 16)) return "unspecified";
  if (zero(0, 15) && at(15) === 1) return "loopback";
  // IPv4-mapped (::ffff:a.b.c.d): the address is the IPv4 one.
  if (zero(0, 10) && at(10) === 0xff && at(11) === 0xff) return embedded(12);
  // NAT64 (64:ff9b::/96) reaches the IPv4 address in its last four bytes; the rest of
  // 64:ff9b::/32 is for local translators.
  if (at(0) === 0x00 && at(1) === 0x64 && at(2) === 0xff && at(3) === 0x9b)
    return zero(4, 12) ? embedded(12) : "reserved";
  // The rest of ::/8 is reserved by the IETF (IPv4-compatible and translated forms included).
  if (at(0) === 0) return "reserved";
  // 6to4 (2002::/16) carries an IPv4 address in bytes 2..5.
  if (at(0) === 0x20 && at(1) === 0x02) return embedded(2);
  // Teredo (2001::/32) and the documentation net (2001:db8::/32).
  if (at(0) === 0x20 && at(1) === 0x01 && at(2) === 0 && at(3) === 0) return "reserved";
  if (at(0) === 0x20 && at(1) === 0x01 && at(2) === 0x0d && at(3) === 0xb8) return "reserved";
  // The instance metadata service over IPv6 (fd00:ec2::254).
  if (at(0) === 0xfd && at(1) === 0 && at(2) === 0x0e && at(3) === 0xc2 && zero(4, 14))
    if (at(14) === 0x02 && at(15) === 0x54) return "metadata";
  if ((at(0) & 0xfe) === 0xfc) return "private";
  if (at(0) === 0xfe && (at(1) & 0xc0) === 0x80) return "link-local";
  if (at(0) === 0xfe && (at(1) & 0xc0) === 0xc0) return "private";
  if (at(0) === 0xff) return "multicast";
  // Global unicast is 2000::/3; everything else is unassigned.
  if ((at(0) & 0xe0) !== 0x20) return "reserved";
  return "public";
}

/**
 * What kind of address this is. Anything that is not an address this function can read is
 * `reserved`: the gate treats what it cannot classify as not public.
 */
export function classifyAddress(ip: string): AddressClass {
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const v4 = v4Bytes(bare);
  if (v4) return classifyV4(v4);
  const v6 = v6Bytes(bare);
  if (v6) return classifyV6(v6);
  return "reserved";
}

const CLASS_WORDS: Record<Exclude<AddressClass, "public">, string> = {
  loopback: "a loopback address",
  private: "a private address",
  "link-local": "a link-local address",
  cgnat: "a carrier-grade NAT address",
  metadata: "a cloud metadata address",
  unspecified: "an unspecified address",
  multicast: "a multicast address",
  reserved: "a reserved address",
};

// ---- entries ---------------------------------------------------------------------------

export interface HostEntry {
  /** The entry as the list keeps it: lowercase, punycode, `*.` for subdomains, `:port` when named. */
  entry: string;
  host: string;
  wildcard: boolean;
  port: number | null;
}

export type HostEntryResult = ({ ok: true } & HostEntry) | { ok: false; error: string };

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * Read one entry of the allowed list as a person typed it. Every refusal is a sentence that
 * says what to type instead. `strict` (a server of workspaces) also refuses an entry that
 * could only ever name the server's own network.
 */
export function parseHostEntry(raw: unknown, opts: { strict?: boolean } = {}): HostEntryResult {
  const no = (error: string): HostEntryResult => ({ ok: false, error });
  if (typeof raw !== "string" || !raw.trim()) return no("Type a host, like example.com.");
  let text = raw.trim().toLowerCase();
  if (text.length > 260) return no("That is too long to be a host.");
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(text))
    return no("Leave out the http:// part: an entry is a host, like example.com.");
  if (/[/?#@\s\\]/.test(text))
    return no("An entry is a host only, like example.com: no path, no user name, no spaces.");
  let wildcard = false;
  if (text.startsWith("*.")) {
    wildcard = true;
    text = text.slice(2);
  }
  if (text.includes("*")) return no("A star stands for subdomains and comes first: *.example.com.");
  let port: number | null = null;
  let host = text;
  const bracket = text.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracket) {
    host = bracket[1] as string;
    if (isIP(host) !== 6)
      return no("That is not an address: an IPv6 one reads like [2001:db8::1].");
    if (bracket[2] !== undefined) port = Number(bracket[2]);
  } else if (isIP(text) === 6) {
    host = text;
  } else {
    const colon = text.lastIndexOf(":");
    if (colon >= 0) {
      const p = text.slice(colon + 1);
      if (!/^\d{1,5}$/.test(p)) return no("A port is a number after the host: example.com:8443.");
      port = Number(p);
      host = text.slice(0, colon);
    }
  }
  if (port !== null && (port < 1 || port > 65535)) return no("A port is a number from 1 to 65535.");
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return no("Type a host, like example.com.");
  const family = isIP(host);
  if (family) {
    if (wildcard) return no("A star goes before a name, not an address.");
    const kind = classifyAddress(host);
    if (kind === "metadata")
      return no("That is a cloud metadata address. It is never reachable from an agent.");
    if (opts.strict && kind !== "public")
      return no(
        `${host} is ${CLASS_WORDS[kind]}. Addresses inside the server's own network are never reachable from a workspace.`,
      );
    const shown = family === 6 ? `[${canonicalV6(host)}]` : host;
    return {
      ok: true,
      entry: port === null ? shown : `${shown}:${port}`,
      host: family === 6 ? canonicalV6(host) : host,
      wildcard: false,
      port,
    };
  }
  // A name: letters of any script are kept as the URL parser spells them (punycode).
  let ascii: string;
  try {
    ascii = new URL(`http://${host}/`).hostname;
  } catch {
    return no("That does not read as a host. An entry looks like example.com.");
  }
  if (isIP(ascii) || ascii.startsWith("["))
    return no("Write an address in its plain form, like 203.0.113.7.");
  const labels = ascii.split(".");
  if (!labels.every((l) => LABEL.test(l)))
    return no("That does not read as a host. An entry looks like example.com.");
  if (wildcard && labels.length < 2)
    return no(
      `*.${ascii} would allow every site that ends in .${ascii}. Name the site: *.example.${ascii}.`,
    );
  if (opts.strict && (ascii === "localhost" || ascii.endsWith(".localhost")))
    return no("localhost is this server itself. It is never reachable from a workspace.");
  const entryHost = wildcard ? `*.${ascii}` : ascii;
  return {
    ok: true,
    entry: port === null ? entryHost : `${entryHost}:${port}`,
    host: ascii,
    wildcard,
    port,
  };
}

/** An IPv6 address the way the URL parser prints it, so list entries and URL hosts compare. */
function canonicalV6(ip: string): string {
  try {
    return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return ip.toLowerCase();
  }
}

/** A policy from stored JSON: unknown modes fall to `allowlist`, entries that do not parse are dropped. */
export function normalizeEgressPolicy(
  raw: unknown,
  fallback: EgressPolicy = DEFAULT_EGRESS_POLICY,
): EgressPolicy {
  if (!raw || typeof raw !== "object") return { mode: fallback.mode, hosts: [...fallback.hosts] };
  const r = raw as { mode?: unknown; hosts?: unknown };
  const hosts: string[] = [];
  for (const h of Array.isArray(r.hosts) ? r.hosts : []) {
    const parsed = parseHostEntry(h);
    if (parsed.ok && !hosts.includes(parsed.entry)) hosts.push(parsed.entry);
    if (hosts.length >= MAX_EGRESS_HOSTS) break;
  }
  return { mode: r.mode === "open" ? "open" : "allowlist", hosts };
}

const DEFAULT_PORTS: Record<string, number> = { "http:": 80, "https:": 443 };

interface Match {
  /** The host is allowed on this port. */
  allowed: boolean;
  /** An exact entry (not `*.`, not `open`) names the host on this port. */
  exact: boolean;
  /** The host is on the list, on other ports only. */
  otherPort: boolean;
}

/** How the policy reads a host and a port. Pure; `host` is as the URL parser spells it. */
export function matchPolicy(
  policy: EgressPolicy,
  host: string,
  port: number,
  scheme: string,
): Match {
  const standard = port === DEFAULT_PORTS[scheme];
  let allowed = false;
  let exact = false;
  let otherPort = false;
  for (const raw of policy.hosts) {
    const e = parseHostEntry(raw);
    if (!e.ok) continue;
    const names = e.wildcard ? host.endsWith(`.${e.host}`) : host === e.host;
    if (!names) continue;
    const onPort = e.port === null ? standard : e.port === port;
    if (!onPort) {
      otherPort = true;
      continue;
    }
    allowed = true;
    if (!e.wildcard) exact = true;
  }
  if (!allowed && policy.mode === "open" && standard) allowed = true;
  return { allowed, exact, otherPort };
}

// ---- refusals --------------------------------------------------------------------------

/** The firewall said no. `message` is a sentence a person can act on. */
export class EgressRefused extends Error {
  constructor(
    readonly code: EgressRefusalCode,
    /** The host as a person reads it; for a refusal an admin can lift, the entry they would add. */
    readonly host: string,
    message: string,
    readonly url: string = "",
  ) {
    super(message);
    this.name = "EgressRefused";
  }
  /** Whether allowing `host` on the list would let the call through. */
  get askable(): boolean {
    return this.code === "not_allowed" || this.code === "port";
  }
}

const REACHED = new WeakMap<object, string[]>();

/** The hosts a failed `request` had already contacted before it failed (a redirect chain). */
export function hostsReachedBefore(err: unknown): readonly string[] {
  return (err && typeof err === "object" ? REACHED.get(err) : undefined) ?? [];
}

/** Whether an admin's "allow" can lift a refusal of this kind. */
export function refusalAskable(code: EgressRefusalCode): boolean {
  return code === "not_allowed" || code === "port";
}

// ---- the gate --------------------------------------------------------------------------

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface EgressOptions {
  /** The workspace's policy at this moment; read on every call, so a change applies at once. */
  policy: () => EgressPolicy;
  /** A server of workspaces: non-public addresses are refused whatever the list says. */
  strict: boolean;
  /** The workspace's name, for the sentences ("Acme"). */
  workspace?: (() => string) | undefined;
  /** Every address a name answers with (tests inject; `dns.lookup` with `all` by default). */
  resolve?: ((host: string) => Promise<ResolvedAddress[]>) | undefined;
  /**
   * Where the socket really goes for a checked address (tests point a "public" address at a
   * server on this machine). Never set outside a test.
   */
  dial?: ((to: { address: string; port: number }) => { address: string; port: number }) | undefined;
}

export interface EgressCheck {
  url: URL;
  /** The host as the URL parser spells it, without brackets. */
  host: string;
  port: number;
  /** The address that was checked; the connection is made to it and nowhere else. */
  address: string;
  family: 4 | 6;
}

export interface EgressRequest {
  url: string;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** The whole call, redirects included. 15 s by default, 60 s at most. */
  timeoutMs?: number;
  /** How much of the response is read. 1 MiB by default, 8 MiB at most. */
  maxBytes?: number;
  /** Redirect hops followed (GET and HEAD only). 5 by default. */
  maxRedirects?: number;
}

export interface EgressResponse {
  status: number;
  /** The URL that answered, after redirects. */
  url: string;
  headers: Record<string, string>;
  body: Buffer;
  /** The response was longer than `maxBytes`; `body` is its beginning. */
  truncated: boolean;
  /** Every host that was contacted, in order. */
  hosts: string[];
}

/** What a tool holds: the gate, and nothing else of the network. */
export interface Net {
  request(req: EgressRequest): Promise<EgressResponse>;
  /**
   * The verdict alone. `quiet` keeps a refusal out of the session's record: for the many
   * requests a rendered page makes on its own, where only the page itself is the step.
   */
  check(url: string, opts?: { quiet?: boolean }): Promise<EgressCheck>;
}

const MAX_TIMEOUT_MS = 60_000;
const MAX_BYTES = 8 * 1024 * 1024;
/** Headers a caller may not set: the gate writes them. */
const OWN_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding"]);
/** Headers that do not follow a redirect to another host. */
const SECRET_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);

function systemResolve(host: string): Promise<ResolvedAddress[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(host, { all: true, verbatim: true }, (err, list) => {
      if (err) reject(err);
      else
        resolve(
          list.map(
            (a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }) as ResolvedAddress,
          ),
        );
    });
  });
}

export class Egress implements Net {
  private readonly resolveHost: (host: string) => Promise<ResolvedAddress[]>;

  constructor(private readonly opts: EgressOptions) {
    this.resolveHost = opts.resolve ?? systemResolve;
  }

  /** The policy and the mode of the server, for a tool's description of what it may reach. */
  describe(): EgressPolicy & { strict: boolean } {
    const p = this.opts.policy();
    return { mode: p.mode, hosts: [...p.hosts], strict: this.opts.strict };
  }

  private where(): string {
    const name = this.opts.workspace?.().trim();
    return name ? `${name}'s allowed list` : "the allowed list";
  }

  /**
   * Steps 1 to 4 of the module comment for one URL. Answers the address the connection must
   * be made to; throws `EgressRefused`, or a plain error when the name does not resolve.
   */
  async check(raw: string): Promise<EgressCheck> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new EgressRefused("url", "", "That is not a web address.", String(raw).slice(0, 200));
    }
    const shown = url.href.slice(0, 500);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new EgressRefused(
        "scheme",
        url.hostname,
        `Only http and https addresses can be reached. ${url.protocol.replace(/:$/, "")} is not one of them.`,
        shown,
      );
    if (url.username || url.password)
      throw new EgressRefused(
        "credentials",
        url.hostname,
        "An address that carries a user name or a password is refused. Leave them out of it.",
        shown,
      );
    let host = url.hostname.toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    if (host.endsWith(".")) host = host.slice(0, -1);
    if (!host) throw new EgressRefused("url", "", "That is not a web address.", shown);
    const port = url.port ? Number(url.port) : (DEFAULT_PORTS[url.protocol] as number);
    const literal = isIP(host);
    const policy = this.opts.policy();
    const match = matchPolicy(policy, host, port, url.protocol);
    const entry = literal === 6 ? `[${host}]` : host;
    // The entry an admin would add to let this call through.
    const want = port === DEFAULT_PORTS[url.protocol] ? entry : `${entry}:${port}`;
    // An address written out is classified before the list is read: on a server of
    // workspaces no entry could let it through, and the sentence should say why.
    if (literal) this.checkAddress(host, host, match.exact, want, shown);
    if (!match.allowed) {
      // In `open` mode, and for a host the list names on other ports, only the port is in the way.
      if (match.otherPort || policy.mode === "open")
        throw new EgressRefused(
          "port",
          `${entry}:${port}`,
          `${host} is reachable, but not on port ${port}. An admin can allow ${entry}:${port} in Settings, Workspace.`,
          shown,
        );
      throw new EgressRefused(
        "not_allowed",
        want,
        `${want} is not on ${this.where()}. An admin can allow it in Settings, Workspace.`,
        shown,
      );
    }
    if (literal) return { url, host, port, address: host, family: literal === 6 ? 6 : 4 };
    let answers: ResolvedAddress[];
    try {
      answers = await this.resolveHost(host);
    } catch {
      throw new Error(`${host} could not be found.`);
    }
    if (answers.length === 0) throw new Error(`${host} could not be found.`);
    // Every answer is checked: a name that answers with one inside address is refused whole.
    for (const a of answers) this.checkAddress(host, a.address, match.exact, want, shown);
    const first = answers[0] as ResolvedAddress;
    return { url, host, port, address: first.address, family: first.family };
  }

  /** Step 4: refuse an address that is not public, as the mode of the server says. */
  private checkAddress(
    host: string,
    address: string,
    exact: boolean,
    want: string,
    url: string,
  ): void {
    const kind = classifyAddress(address);
    if (kind === "public") return;
    const what = CLASS_WORDS[kind];
    const is = host === address ? `${host} is ${what}` : `${host} resolves to ${what} (${address})`;
    if (kind === "metadata")
      throw new EgressRefused(
        "address",
        host,
        `${is}. Cloud metadata addresses are never reachable from an agent.`,
        url,
      );
    if (this.opts.strict)
      throw new EgressRefused(
        "address",
        host,
        `${is}. Addresses inside the server's own network are never reachable from a workspace.`,
        url,
      );
    if (!exact)
      throw new EgressRefused(
        "not_allowed",
        want,
        `${is}. An address inside the network is reachable only when an admin names the host on ${this.where()}, in Settings, Workspace.`,
        url,
      );
  }

  async request(req: EgressRequest): Promise<EgressResponse> {
    const method = req.method ?? "GET";
    const reads = method === "GET" || method === "HEAD";
    const timeoutMs = Math.min(Math.max(1, req.timeoutMs ?? 15_000), MAX_TIMEOUT_MS);
    const maxBytes = Math.min(Math.max(1, req.maxBytes ?? 1024 * 1024), MAX_BYTES);
    const maxRedirects = reads ? Math.min(Math.max(0, req.maxRedirects ?? 5), 10) : 0;
    const deadline = Date.now() + timeoutMs;
    const body =
      req.body === undefined
        ? null
        : typeof req.body === "string"
          ? Buffer.from(req.body, "utf8")
          : Buffer.from(req.body);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      const name = k.toLowerCase();
      if (OWN_HEADERS.has(name) || /[\r\n]/.test(k) || /[\r\n]/.test(String(v))) continue;
      headers[name] = String(v);
    }
    const hosts: string[] = [];
    try {
      return await this.follow(
        req.url,
        method,
        headers,
        body,
        deadline,
        maxBytes,
        maxRedirects,
        hosts,
      );
    } catch (err) {
      if (err && typeof err === "object" && hosts.length) REACHED.set(err, hosts);
      throw err;
    }
  }

  private async follow(
    start: string,
    method: string,
    given: Record<string, string>,
    body: Buffer | null,
    deadline: number,
    maxBytes: number,
    maxRedirects: number,
    hosts: string[],
  ): Promise<EgressResponse> {
    const reads = method === "GET" || method === "HEAD";
    let headers = given;
    let url = start;
    let from: string | null = null;
    for (let hop = 0; ; hop++) {
      // Every hop is a new call as far as the firewall is concerned.
      const checked = await this.check(url);
      if (from !== null && from !== checked.host)
        headers = Object.fromEntries(
          Object.entries(headers).filter(([k]) => !SECRET_HEADERS.has(k)),
        );
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`${checked.host} did not answer in time.`);
      const res = await this.send(checked, method, headers, body, left, maxBytes);
      if (!hosts.includes(checked.host)) hosts.push(checked.host);
      const location = res.headers.location;
      if (reads && res.status >= 300 && res.status < 400 && location) {
        if (hop >= maxRedirects)
          throw new EgressRefused(
            "redirects",
            checked.host,
            `${checked.host} redirected more than ${maxRedirects} time${maxRedirects === 1 ? "" : "s"}.`,
            checked.url.href.slice(0, 500),
          );
        let next: URL;
        try {
          next = new URL(location, checked.url);
        } catch {
          throw new Error(`${checked.host} redirected to something that is not an address.`);
        }
        from = checked.host;
        url = next.href;
        continue;
      }
      return { ...res, url: checked.url.href, hosts };
    }
  }

  /** Step 5: one request to the checked address, read to the cap. */
  private send(
    to: EgressCheck,
    method: string,
    headers: Record<string, string>,
    body: Buffer | null,
    timeoutMs: number,
    maxBytes: number,
  ): Promise<Omit<EgressResponse, "url" | "hosts">> {
    const secure = to.url.protocol === "https:";
    const target = this.opts.dial?.({ address: to.address, port: to.port }) ?? {
      address: to.address,
      port: to.port,
    };
    const named = isIP(to.host) === 0;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const request = (secure ? httpsRequest : httpRequest)({
        // The socket goes to the address that was checked; the name rides in the request.
        host: target.address,
        port: target.port,
        method,
        path: `${to.url.pathname}${to.url.search}`,
        headers: {
          "user-agent": "Henosis-Agent/1",
          accept: "text/html,application/json,text/*;q=0.9,*/*;q=0.5",
          "accept-encoding": "gzip, deflate, br",
          ...headers,
          host: to.url.host,
          ...(body ? { "content-length": String(body.length) } : {}),
        },
        // No shared agent: a pooled socket would be a connection nobody checked for this call.
        agent: false,
        ...(secure && named ? { servername: to.host } : {}),
      });
      const timer = setTimeout(() => {
        request.destroy();
        finish(() => reject(new Error(`${to.host} did not answer in time.`)));
      }, timeoutMs);
      request.on("error", (err: Error) =>
        finish(() => reject(new Error(`${to.host} could not be reached: ${err.message}`))),
      );
      request.on("response", (res: IncomingMessage) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers))
          if (v !== undefined) out[k] = Array.isArray(v) ? v.join(", ") : v;
        const bodiless = method === "HEAD" || res.statusCode === 204 || res.statusCode === 304;
        const encoding = bodiless ? "" : (out["content-encoding"] ?? "").trim().toLowerCase();
        const stream =
          encoding === "gzip" || encoding === "x-gzip"
            ? res.pipe(createGunzip())
            : encoding === "deflate"
              ? res.pipe(createInflate())
              : encoding === "br"
                ? res.pipe(createBrotliDecompress())
                : res;
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        const done = () =>
          finish(() =>
            resolve({
              status: res.statusCode ?? 0,
              headers: out,
              body: Buffer.concat(chunks),
              truncated,
            }),
          );
        stream.on("data", (c: Buffer) => {
          if (truncated) return;
          if (size + c.length > maxBytes) {
            chunks.push(c.subarray(0, maxBytes - size));
            size = maxBytes;
            truncated = true;
            // The rest is not read: the connection is dropped and what came is the answer.
            request.destroy();
            done();
            return;
          }
          size += c.length;
          chunks.push(c);
        });
        stream.on("end", done);
        stream.on("error", (err: Error) => {
          if (truncated) return;
          finish(() =>
            reject(new Error(`${to.host} sent a response that could not be read: ${err.message}`)),
          );
        });
        res.on("error", (err: Error) => {
          if (truncated) return;
          finish(() => reject(new Error(`${to.host} could not be read: ${err.message}`)));
        });
      });
      if (body) request.write(body);
      request.end();
    });
  }
}
