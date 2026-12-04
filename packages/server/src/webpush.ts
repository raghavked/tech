/**
 * Web push with nothing outside the server but the browser's own push service
 * (docs/30_notifications.md). Three small parts, all node:crypto:
 *
 * - The message is encrypted for one browser: RFC 8291, which is the `aes128gcm` content
 *   coding of RFC 8188 keyed by an ECDH agreement with the browser's `p256dh` key and its
 *   `auth` secret. The push service carries the bytes and cannot read them.
 * - The request says who sends it: VAPID, RFC 8292, a short ES256 token over the push
 *   service's origin, signed with the server's own P-256 key pair.
 * - The address is checked before it is dialled: a push endpoint is an address a person
 *   hands the server, so only the push services browsers use are called (`checkPushEndpoint`).
 *
 * The tests run the RFCs' own examples through `encryptPush`, `decryptPush`, `encodeAes128gcm`
 * and `verifyVapid` (test/webpush.test.ts).
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CURVE = "prime256v1";
/** One record carries the whole message; a push service takes 4096 bytes of body at most. */
const RECORD_SIZE = 4096;
/** The most plaintext one message may carry, so header, padding and tag fit in 4096 bytes. */
export const MAX_PUSH_PAYLOAD = 3000;

export const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
export const unb64u = (s: string): Buffer => Buffer.from(s, "base64url");

/** HKDF with SHA-256 (RFC 5869) for an output of one block or less, which is all this needs. */
function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Buffer {
  const prk = createHmac("sha256", salt).update(ikm).digest();
  return createHmac("sha256", prk)
    .update(Buffer.concat([info, Buffer.from([1])]))
    .digest()
    .subarray(0, length);
}

const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0");

/**
 * RFC 8188 `aes128gcm`, one record: salt (16), record size (4), key id length (1), key id,
 * then the ciphertext of the plaintext, one padding delimiter (2: this is the last record)
 * and the tag.
 */
export function encodeAes128gcm(
  plaintext: Uint8Array,
  ikm: Uint8Array,
  salt: Uint8Array,
  keyId: Uint8Array = new Uint8Array(0),
): Buffer {
  if (salt.length !== 16) throw new Error("the salt is 16 bytes");
  if (plaintext.length + 17 > RECORD_SIZE) throw new Error("the message does not fit one record");
  const key = hkdf(salt, ikm, CEK_INFO, 16);
  const nonce = hkdf(salt, ikm, NONCE_INFO, 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(plaintext), cipher.update(Buffer.from([2]))]);
  cipher.final();
  const header = Buffer.alloc(21);
  Buffer.from(salt).copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(keyId.length, 20);
  return Buffer.concat([header, keyId, body, cipher.getAuthTag()]);
}

/** The parts of an `aes128gcm` body: what `decodeAes128gcm` needs before it has the key. */
export function splitAes128gcm(body: Uint8Array): {
  salt: Buffer;
  recordSize: number;
  keyId: Buffer;
  ciphertext: Buffer;
} {
  const b = Buffer.from(body);
  if (b.length < 21 + 17) throw new Error("not an aes128gcm body: too short");
  const idLength = b.readUInt8(20);
  if (b.length < 21 + idLength + 17) throw new Error("not an aes128gcm body: too short");
  return {
    salt: b.subarray(0, 16),
    recordSize: b.readUInt32BE(16),
    keyId: b.subarray(21, 21 + idLength),
    ciphertext: b.subarray(21 + idLength),
  };
}

/** Open a one-record `aes128gcm` body with its input keying material; the padding is taken off. */
export function decodeAes128gcm(body: Uint8Array, ikm: Uint8Array): Buffer {
  const { salt, ciphertext } = splitAes128gcm(body);
  const key = hkdf(salt, ikm, CEK_INFO, 16);
  const nonce = hkdf(salt, ikm, NONCE_INFO, 12);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  // The plaintext ends at the last byte that is not zero: the delimiter (1, or 2 on the last record).
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  if (end < 0 || (padded[end] !== 1 && padded[end] !== 2))
    throw new Error("not an aes128gcm record: no padding delimiter");
  return padded.subarray(0, end);
}

/** What a browser gives when it subscribes: its public key and its secret, base64url. */
export interface PushKeys {
  p256dh: string;
  auth: string;
}

/** Whether keys read as a browser's: a 65-byte uncompressed P-256 point and a 16-byte secret. */
export function validPushKeys(keys: PushKeys): boolean {
  try {
    const pub = unb64u(keys.p256dh);
    if (pub.length !== 65 || pub[0] !== 4) return false;
    if (unb64u(keys.auth).length !== 16) return false;
    // A point that is not on the curve is refused here, not when the first notice is sent.
    const probe = createECDH(CURVE);
    probe.generateKeys();
    probe.computeSecret(pub);
    return true;
  } catch {
    return false;
  }
}

/** RFC 8291 section 3.3: the keying material both sides derive from the ECDH secret. */
function pushIkm(secret: Uint8Array, auth: Uint8Array, uaPublic: Uint8Array, asPublic: Uint8Array) {
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  return hkdf(auth, secret, info, 32);
}

/**
 * Encrypt one message for one subscription (RFC 8291). A new key pair and salt are made for
 * every message; `salt` and `localPrivateKey` exist so the RFC's example can be reproduced.
 */
export function encryptPush(
  plaintext: Uint8Array,
  keys: PushKeys,
  fixed: { salt?: Uint8Array; localPrivateKey?: Uint8Array } = {},
): Buffer {
  if (plaintext.length > MAX_PUSH_PAYLOAD)
    throw new Error(`a push message carries ${MAX_PUSH_PAYLOAD} bytes at most`);
  const uaPublic = unb64u(keys.p256dh);
  const auth = unb64u(keys.auth);
  const local = createECDH(CURVE);
  if (fixed.localPrivateKey) local.setPrivateKey(Buffer.from(fixed.localPrivateKey));
  else local.generateKeys();
  const asPublic = local.getPublicKey();
  const ikm = pushIkm(local.computeSecret(uaPublic), auth, uaPublic, asPublic);
  return encodeAes128gcm(plaintext, ikm, fixed.salt ?? randomBytes(16), asPublic);
}

/** What the browser does with a message: open it with the subscription's private key and secret. */
export function decryptPush(
  body: Uint8Array,
  subscription: { privateKey: string; auth: string },
): Buffer {
  const { keyId } = splitAes128gcm(body);
  const ua = createECDH(CURVE);
  ua.setPrivateKey(unb64u(subscription.privateKey));
  const ikm = pushIkm(ua.computeSecret(keyId), unb64u(subscription.auth), ua.getPublicKey(), keyId);
  return decodeAes128gcm(body, ikm);
}

/** A subscription a test or a stand-in browser makes for itself: the keys a browser would hold. */
export function makeSubscriptionKeys(): { privateKey: string; keys: PushKeys } {
  const ua = createECDH(CURVE);
  ua.generateKeys();
  return {
    privateKey: b64u(ua.getPrivateKey()),
    keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(randomBytes(16)) },
  };
}

// ---- VAPID (RFC 8292) -------------------------------------------------------------------

/** The server's push identity: a P-256 key pair (raw, base64url) and a contact for the push service. */
export interface Vapid {
  publicKey: string;
  privateKey: string;
  /** `mailto:` or `https:`: who a push service writes to about this server's messages. */
  subject: string;
}

/** A new key pair, as `henosis vapid` prints it. */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const pair = createECDH(CURVE);
  pair.generateKeys();
  return { publicKey: b64u(pair.getPublicKey()), privateKey: b64u(pair.getPrivateKey()) };
}

/** The public key a private key belongs to, or null when the private key is not one. */
function publicOf(privateKey: string): string | null {
  try {
    const raw = unb64u(privateKey);
    if (raw.length !== 32) return null;
    const pair = createECDH(CURVE);
    pair.setPrivateKey(raw);
    return b64u(pair.getPublicKey());
  } catch {
    return null;
  }
}

const VAPID_FILE = "vapid.json";
const NO_SUBJECT = "mailto:push@henosis.invalid";

/** A contact as a push service accepts it: `mailto:` or `https:`; anything else is a usage error. */
function subjectOf(raw: string | undefined, fallback: string): string {
  const s = raw?.trim();
  if (!s) return fallback;
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(s) || /^https:\/\/\S+$/.test(s)) return s;
  if (/^[^\s@:]+@[^\s@]+$/.test(s)) return `mailto:${s}`;
  throw new Error(
    "HENOSIS_VAPID_SUBJECT is a contact for the push service: mailto:you@example.com or an https address.",
  );
}

/**
 * The server's push key pair: `HENOSIS_VAPID_PUBLIC_KEY` and `HENOSIS_VAPID_PRIVATE_KEY` when
 * both are set (with `HENOSIS_VAPID_SUBJECT`); else, when `localDir` is given (a folder store
 * on this machine), a pair kept in `<localDir>/vapid.json`, made on first use, as the keys
 * secret is. Null when neither applies: push is off and Settings says so.
 */
export function vapidFrom(
  env: Record<string, string | undefined>,
  localDir?: string | null,
): Vapid | null {
  const publicKey = env.HENOSIS_VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.HENOSIS_VAPID_PRIVATE_KEY?.trim();
  // Without a contact of its own the sender's address stands in, where there is one.
  const from = env.HENOSIS_MAIL_FROM?.match(/[^\s<>@]+@[^\s<>@]+/)?.[0];
  const subject = subjectOf(env.HENOSIS_VAPID_SUBJECT, from ? `mailto:${from}` : NO_SUBJECT);
  if (publicKey || privateKey) {
    if (!publicKey || !privateKey)
      throw new Error(
        "Set both HENOSIS_VAPID_PUBLIC_KEY and HENOSIS_VAPID_PRIVATE_KEY, or neither. `henosis vapid` prints a pair.",
      );
    if (publicOf(privateKey) !== publicKey)
      throw new Error(
        "HENOSIS_VAPID_PUBLIC_KEY and HENOSIS_VAPID_PRIVATE_KEY are not a pair. `henosis vapid` prints one.",
      );
    return { publicKey, privateKey, subject };
  }
  if (!localDir) return null;
  const file = join(localDir, VAPID_FILE);
  if (existsSync(file)) {
    try {
      const kept = JSON.parse(readFileSync(file, "utf8")) as Partial<Vapid>;
      if (kept.publicKey && kept.privateKey && publicOf(kept.privateKey) === kept.publicKey)
        return { publicKey: kept.publicKey, privateKey: kept.privateKey, subject };
    } catch {
      // A file that does not read as a pair is replaced by a new one.
    }
  }
  const made = generateVapidKeys();
  mkdirSync(localDir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return { ...made, subject };
}

/** How long one VAPID token is good for. A push service accepts a day at most. */
const VAPID_TTL_S = 12 * 60 * 60;

function privateKeyObject(vapid: Pick<Vapid, "publicKey" | "privateKey">) {
  const pub = unb64u(vapid.publicKey);
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64u(pub.subarray(1, 33)),
      y: b64u(pub.subarray(33, 65)),
      d: vapid.privateKey,
    },
    format: "jwk",
  });
}

/** The `Authorization` header of a push request: `vapid t=<token>, k=<public key>` (RFC 8292). */
export function vapidAuthorization(vapid: Vapid, endpoint: string, nowMs: number): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(
    Buffer.from(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(nowMs / 1000) + VAPID_TTL_S,
        sub: vapid.subject,
      }),
    ),
  );
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: privateKeyObject(vapid),
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${vapid.publicKey}`;
}

/** What a push service checks: the token's signature under the key beside it. Null when it fails. */
export function verifyVapid(
  authorization: string,
): { aud: string; exp: number; sub: string; publicKey: string } | null {
  const m = authorization.match(/^vapid\s+(.*)$/i);
  if (!m) return null;
  const parts = new Map<string, string>();
  for (const part of (m[1] as string).split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) parts.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const token = parts.get("t");
  const publicKey = parts.get("k");
  if (!token || !publicKey) return null;
  const [header, claims, signature] = token.split(".");
  if (!header || !claims || !signature) return null;
  try {
    const pub = unb64u(publicKey);
    if (pub.length !== 65 || pub[0] !== 4) return null;
    const head = JSON.parse(unb64u(header).toString("utf8")) as { alg?: unknown };
    if (head.alg !== "ES256") return null;
    const key = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) },
      format: "jwk",
    });
    const good = verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key, dsaEncoding: "ieee-p1363" },
      unb64u(signature),
    );
    if (!good) return null;
    const c = JSON.parse(unb64u(claims).toString("utf8")) as Record<string, unknown>;
    if (typeof c.aud !== "string" || typeof c.exp !== "number" || typeof c.sub !== "string")
      return null;
    return { aud: c.aud, exp: c.exp, sub: c.sub, publicKey };
  } catch {
    return null;
  }
}

// ---- The address ------------------------------------------------------------------------

/**
 * The push services browsers use: Chrome and the browsers built on it, Firefox, Safari, Edge.
 * A name that starts with `*.` matches any host under it.
 */
export const PUSH_HOSTS: readonly string[] = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
  "*.notify.windows.com",
];

/** `HENOSIS_PUSH_HOSTS`: more hosts whoever runs the server allows (`host` or `host:port`, by comma). */
export function pushHostsFromEnv(env: Record<string, string | undefined>): string[] {
  return (env.HENOSIS_PUSH_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Whether a push endpoint may be saved and dialled. It must be an https address, with no
 * name and password in it, on the usual port, of one of the push services browsers use.
 * A host the operator added (`extra`) is allowed with the port it names; plain http only
 * when that host is this machine (a test's stand-in).
 */
export function checkPushEndpoint(
  raw: string,
  extra: readonly string[] = [],
): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "That is not a push address." };
  }
  if (url.username || url.password)
    return { ok: false, reason: "A push address carries no name or password." };
  const host = url.hostname.toLowerCase();
  const hostPort = url.port ? `${host}:${url.port}` : host;
  const added = extra.some((h) => h === hostPort);
  if (added) {
    if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(host)))
      return { ok: true, url };
    return { ok: false, reason: "A push address is an https address." };
  }
  if (url.protocol !== "https:")
    return { ok: false, reason: "A push address is an https address." };
  const known =
    !url.port &&
    PUSH_HOSTS.some((h) =>
      h.startsWith("*.") ? host.endsWith(h.slice(1)) && host.length > h.length - 1 : host === h,
    );
  if (!known)
    return {
      ok: false,
      reason:
        "This server sends notices only through the push services browsers use (Chrome, Firefox, Safari, Edge). This address is not one of theirs.",
    };
  return { ok: true, url };
}
