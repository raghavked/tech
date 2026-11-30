/**
 * Where a workspace's `custom` model endpoint may point (providersApi.ts, models.ts).
 *
 * A workspace gives a base URL and the server then sends requests there, with the workspace's
 * key, from inside the server's own network. On a server of workspaces that is a way to reach
 * what only the server can: its loopback, its private network, the cloud's metadata address.
 * So there a base URL is https, and every address its host resolves to is a public one. The
 * rule is applied twice: when the URL is saved (`assertEndpoint`), and at every call, on the
 * very address the connection is made to (`guardedFetch` resolves the name itself, refuses a
 * forbidden address, and connects to the address it checked, so a name that changes its
 * answer between the check and the call gains nothing). No redirect is followed.
 *
 * `henosis serve` for one organisation runs on that organisation's own machine and network:
 * there http and private hosts are allowed, which is how a team reaches its own Ollama or
 * vLLM. The policy is the server's (its tenancy), never the workspace's to choose.
 */
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export interface EndpointPolicy {
  /** True on a one-organisation server: http and private, loopback and link-local hosts are allowed. */
  allowPrivate: boolean;
}

/** A base URL or an address the policy refuses, in words the person who typed it can act on. */
export class EndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndpointError";
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
/** Every address a host name resolves to (tests inject one; `dns.lookup` by default). */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

const systemResolver: Resolver = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 })));
    });
  });

/** Addresses that are not the public internet, by what they are. */
const RANGES: [string, number, "ipv4" | "ipv6", string][] = [
  ["0.0.0.0", 8, "ipv4", "this host"],
  ["10.0.0.0", 8, "ipv4", "a private network"],
  ["100.64.0.0", 10, "ipv4", "a shared private network"],
  ["127.0.0.0", 8, "ipv4", "loopback"],
  ["169.254.0.0", 16, "ipv4", "link-local (where cloud metadata lives)"],
  ["172.16.0.0", 12, "ipv4", "a private network"],
  ["192.0.0.0", 24, "ipv4", "a reserved network"],
  ["192.0.2.0", 24, "ipv4", "a documentation network"],
  ["192.168.0.0", 16, "ipv4", "a private network"],
  ["198.18.0.0", 15, "ipv4", "a benchmarking network"],
  ["198.51.100.0", 24, "ipv4", "a documentation network"],
  ["203.0.113.0", 24, "ipv4", "a documentation network"],
  ["224.0.0.0", 4, "ipv4", "multicast"],
  ["240.0.0.0", 4, "ipv4", "a reserved network"],
  ["::", 128, "ipv6", "this host"],
  ["::1", 128, "ipv6", "loopback"],
  ["64:ff9b::", 96, "ipv6", "a translated IPv4 address"],
  ["64:ff9b:1::", 48, "ipv6", "a translated IPv4 address"],
  ["2001:db8::", 32, "ipv6", "a documentation network"],
  ["fc00::", 7, "ipv6", "a private network"],
  ["fe80::", 10, "ipv6", "link-local"],
  ["fec0::", 10, "ipv6", "a private network"],
  ["ff00::", 8, "ipv6", "multicast"],
];

const LISTS = RANGES.map(([net, prefix, family, what]) => {
  const list = new BlockList();
  list.addSubnet(net, prefix, family);
  return { list, what };
});

/** An IPv4 address written inside an IPv6 one (`::ffff:10.0.0.1`, `::ffff:a00:1`), or null. */
function mappedV4(address: string): string | null {
  const m = address
    .toLowerCase()
    .match(/^(?:0*:)*:?ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/);
  if (!m) return null;
  if (m[1]) return m[1];
  const hi = Number.parseInt(m[2] as string, 16);
  const lo = Number.parseInt(m[3] as string, 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Why an address is not a public one (what it is), or null when it is public. */
export function privateAddress(address: string): string | null {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const family = isIP(bare);
  if (family === 0) return "not an address";
  const v4 = family === 6 ? mappedV4(bare) : null;
  if (v4) return privateAddress(v4);
  const kind = family === 6 ? "ipv6" : "ipv4";
  for (const { list, what } of LISTS) if (list.check(bare, kind)) return what;
  return null;
}

/**
 * A base URL as a person typed it, held to the policy and tidied: http or https (https only
 * where private hosts are not allowed), a host, no credentials, query or fragment in it, and
 * no trailing slash. Throws `EndpointError` with what is wrong.
 */
export function cleanBaseUrl(raw: unknown, policy: EndpointPolicy): string {
  if (typeof raw !== "string" || !raw.trim())
    throw new EndpointError("Give the endpoint's base URL, such as https://llm.example.com/v1.");
  const text = raw.trim();
  if (text.length > 300) throw new EndpointError("That base URL is too long.");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new EndpointError("That is not a URL. It starts with https:// and names a host.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new EndpointError("A base URL starts with https://.");
  if (url.protocol === "http:" && !policy.allowPrivate)
    throw new EndpointError("A base URL here starts with https://. Plain http is not sent a key.");
  if (url.username || url.password)
    throw new EndpointError("Leave the key out of the URL. It goes in the key field.");
  if (url.search || url.hash)
    throw new EndpointError("A base URL has no query and no fragment, only a host and a path.");
  if (!url.hostname) throw new EndpointError("That URL names no host.");
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/** The addresses a URL's host stands for, each checked against the policy; throws when one is refused. */
async function admit(
  url: URL,
  policy: EndpointPolicy,
  resolve: Resolver,
): Promise<ResolvedAddress[]> {
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new EndpointError("A base URL starts with https://.");
  if (url.protocol === "http:" && !policy.allowPrivate)
    throw new EndpointError("A base URL here starts with https://. Plain http is not sent a key.");
  const host = hostOf(url);
  const literal = isIP(host);
  let addresses: ResolvedAddress[];
  if (literal) addresses = [{ address: host, family: literal === 6 ? 6 : 4 }];
  else {
    try {
      addresses = await resolve(host);
    } catch {
      throw new EndpointError(`The host ${host} could not be found.`);
    }
    if (addresses.length === 0) throw new EndpointError(`The host ${host} could not be found.`);
  }
  if (!policy.allowPrivate)
    for (const a of addresses) {
      const why = privateAddress(a.address);
      if (why)
        throw new EndpointError(
          `The host ${host} is ${why}, which this server does not call. An endpoint here is on the public internet.`,
        );
    }
  return addresses;
}

/**
 * Whether a base URL may be saved: its shape (`cleanBaseUrl`) and every address its host
 * resolves to right now. Answers the tidied URL; throws `EndpointError`.
 */
export async function assertEndpoint(
  raw: unknown,
  policy: EndpointPolicy,
  resolve: Resolver = systemResolver,
): Promise<string> {
  const clean = cleanBaseUrl(raw, policy);
  await admit(new URL(clean), policy, resolve);
  return clean;
}

/** How much of an answer is read before it is given up as too large. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Statuses whose answer has no body, which a `Response` refuses to be built with one. */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * A `fetch` for a workspace's own endpoint. It resolves the host itself, holds every address
 * to the policy, and connects to an address it checked. It follows no redirect: a 3xx is
 * answered as it is, for the caller to report. Only what the model adapter needs is here
 * (a method, headers, a string body, an abort signal).
 */
export function guardedFetch(
  policy: EndpointPolicy,
  resolve: Resolver = systemResolver,
): typeof fetch {
  return async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const addresses = await admit(url, policy, resolve);
    // The connection is made to what was just checked, whatever the name answers a moment later.
    const lookup: LookupFunction = (_hostname, options, callback) => {
      const wanted = typeof options === "object" && options.family ? options.family : 0;
      const usable = addresses.filter((a) => !wanted || a.family === wanted);
      const list = usable.length ? usable : addresses;
      if (typeof options === "object" && options.all) callback(null, list);
      else {
        const first = list[0] as ResolvedAddress;
        callback(null, first.address, first.family);
      }
    };
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const body = typeof init?.body === "string" ? init.body : undefined;
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise<Response>((done, fail) => {
      const req = send(
        url,
        {
          method: init?.method ?? "GET",
          headers,
          lookup,
          ...(init?.signal ? { signal: init.signal } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              req.destroy(new EndpointError("The endpoint's answer was too large to read."));
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", fail);
          res.on("end", () => {
            const status = res.statusCode ?? 502;
            const out = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              for (const v of Array.isArray(value) ? value : [value]) out.append(name, v);
            }
            // Already decoded by the time it is read here.
            out.delete("content-length");
            done(
              new Response(NO_BODY.has(status) ? null : Buffer.concat(chunks), {
                status: status >= 200 && status <= 599 ? status : 502,
                headers: out,
              }),
            );
          });
        },
      );
      req.on("error", fail);
      req.end(body);
    });
  };
}
