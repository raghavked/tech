/**
 * Web push against the RFCs' own examples: the `aes128gcm` content coding (RFC 8188 section
 * 3.1), message encryption for a subscription (RFC 8291 section 5 and appendix A) and the
 * VAPID token (RFC 8292 section 2.4). Then the server's own key pair and the list of push
 * hosts an endpoint must be on.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  b64u,
  checkPushEndpoint,
  decodeAes128gcm,
  decryptPush,
  encodeAes128gcm,
  encryptPush,
  generateVapidKeys,
  MAX_PUSH_PAYLOAD,
  makeSubscriptionKeys,
  PUSH_HOSTS,
  pushHostsFromEnv,
  splitAes128gcm,
  unb64u,
  validPushKeys,
  vapidAuthorization,
  vapidFrom,
  verifyVapid,
} from "../src/webpush.js";

describe("RFC 8188: the aes128gcm content coding", () => {
  // Section 3.1, "Encryption of a Response".
  const key = unb64u("yqdlZ-tYemfogSmv7Ws5PQ");
  const body = "I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg";

  it("opens the RFC's example", () => {
    expect(decodeAes128gcm(unb64u(body), key).toString("utf8")).toBe("I am the walrus");
    const parts = splitAes128gcm(unb64u(body));
    expect(parts.recordSize).toBe(4096);
    expect(parts.keyId).toHaveLength(0);
  });

  it("writes the RFC's example byte for byte from its key and salt", () => {
    const salt = unb64u("I1BsxtFttlv3u_Oo94xnmw");
    expect(b64u(encodeAes128gcm(Buffer.from("I am the walrus"), key, salt))).toBe(body);
  });

  it("refuses a body that was changed, and one that is too short to be one", () => {
    const changed = unb64u(body);
    changed[changed.length - 1] = (changed[changed.length - 1] as number) ^ 1;
    expect(() => decodeAes128gcm(changed, key)).toThrow();
    expect(() => decodeAes128gcm(Buffer.alloc(10), key)).toThrow(/too short/);
  });
});

describe("RFC 8291: a message encrypted for one subscription", () => {
  // Section 5 and appendix A: the application server's and the user agent's keys, the
  // authentication secret, the salt, and the body they produce.
  const plaintext = "When I grow up, I want to be a watermelon";
  const asPrivate = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
  const asPublic =
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
  const uaPrivate = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";
  const uaPublic =
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
  const auth = "BTBZMqHH6r4Tts7J_aSIgg";
  const salt = "DGv6ra1nlYgDCS1FRnbzlw";
  const body =
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

  it("produces the RFC's body from the RFC's keys, secret and salt", () => {
    const made = encryptPush(
      Buffer.from(plaintext),
      { p256dh: uaPublic, auth },
      { salt: unb64u(salt), localPrivateKey: unb64u(asPrivate) },
    );
    expect(b64u(made)).toBe(body);
    // The header names the sender's public key as the key id, as section 4 says.
    expect(b64u(splitAes128gcm(made).keyId)).toBe(asPublic);
  });

  it("opens the RFC's body with the user agent's private key and secret", () => {
    expect(decryptPush(unb64u(body), { privateKey: uaPrivate, auth }).toString("utf8")).toBe(
      plaintext,
    );
  });

  it("makes a new key and salt for every message, each of which the subscription opens", () => {
    const sub = makeSubscriptionKeys();
    const a = encryptPush(Buffer.from("one"), sub.keys);
    const b = encryptPush(Buffer.from("one"), sub.keys);
    expect(b64u(a)).not.toBe(b64u(b));
    for (const m of [a, b])
      expect(
        decryptPush(m, { privateKey: sub.privateKey, auth: sub.keys.auth }).toString("utf8"),
      ).toBe("one");
    // Somebody else's subscription does not open it.
    const other = makeSubscriptionKeys();
    expect(() => decryptPush(a, { privateKey: other.privateKey, auth: other.keys.auth })).toThrow();
    expect(() => decryptPush(a, { privateKey: sub.privateKey, auth: other.keys.auth })).toThrow();
  });

  it("keeps a message inside what a push service takes, and knows keys that are not a browser's", () => {
    const sub = makeSubscriptionKeys();
    const most = encryptPush(Buffer.alloc(MAX_PUSH_PAYLOAD, 97), sub.keys);
    expect(most.length).toBeLessThanOrEqual(4096);
    expect(() => encryptPush(Buffer.alloc(MAX_PUSH_PAYLOAD + 1), sub.keys)).toThrow(/at most/);
    expect(validPushKeys(sub.keys)).toBe(true);
    expect(validPushKeys({ p256dh: "nope", auth: sub.keys.auth })).toBe(false);
    expect(validPushKeys({ p256dh: sub.keys.p256dh, auth: "c2hvcnQ" })).toBe(false);
    // 65 bytes that start as a point but are not on the curve.
    expect(validPushKeys({ p256dh: b64u(Buffer.alloc(65, 4)), auth: sub.keys.auth })).toBe(false);
  });
});

describe("RFC 8292: the VAPID token", () => {
  // Section 2.4, "Example": the Authorization header of a push request.
  const example =
    "vapid t=eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA, k=BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs";

  it("accepts the RFC's example and reads its claims", () => {
    expect(verifyVapid(example)).toEqual({
      aud: "https://push.example.net",
      exp: 1453523768,
      sub: "mailto:push@example.com",
      publicKey:
        "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs",
    });
  });

  it("refuses the example once a claim or the key was changed", () => {
    expect(verifyVapid(example.replace("eyJhdWQi", "eyJhdWRi"))).toBeNull();
    const other = generateVapidKeys();
    expect(verifyVapid(example.replace(/k=.*$/, `k=${other.publicKey}`))).toBeNull();
    expect(verifyVapid("Bearer abc")).toBeNull();
    expect(verifyVapid("vapid t=a.b.c")).toBeNull();
  });

  it("signs a token of the same shape that verifies under the server's public key", () => {
    const keys = generateVapidKeys();
    const vapid = { ...keys, subject: "mailto:ops@example.com" };
    const now = Date.UTC(2026, 0, 2, 3, 4, 5);
    const header = vapidAuthorization(vapid, "https://fcm.googleapis.com/fcm/send/abc", now);
    const token = header.match(/t=([^,]+)/)?.[1] ?? "";
    expect(JSON.parse(unb64u(token.split(".")[0] ?? "").toString())).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    // The signature is the two 32-byte integers of JWS, not a DER structure.
    expect(unb64u(token.split(".")[2] ?? "")).toHaveLength(64);
    expect(verifyVapid(header)).toEqual({
      // The audience is the push service's origin and nothing of the subscription's path.
      aud: "https://fcm.googleapis.com",
      exp: Math.floor(now / 1000) + 12 * 60 * 60,
      sub: "mailto:ops@example.com",
      publicKey: keys.publicKey,
    });
  });
});

describe("the server's push key pair", () => {
  it("reads a pair from the environment and refuses half a pair or two halves that do not fit", () => {
    const a = generateVapidKeys();
    const b = generateVapidKeys();
    expect(vapidFrom({})).toBeNull();
    expect(
      vapidFrom({
        HENOSIS_VAPID_PUBLIC_KEY: a.publicKey,
        HENOSIS_VAPID_PRIVATE_KEY: ` ${a.privateKey} `,
        HENOSIS_VAPID_SUBJECT: "ops@example.com",
      }),
    ).toEqual({ ...a, subject: "mailto:ops@example.com" });
    expect(() => vapidFrom({ HENOSIS_VAPID_PUBLIC_KEY: a.publicKey })).toThrow(/both/);
    expect(() =>
      vapidFrom({ HENOSIS_VAPID_PUBLIC_KEY: a.publicKey, HENOSIS_VAPID_PRIVATE_KEY: b.privateKey }),
    ).toThrow(/not a pair/);
    expect(() =>
      vapidFrom({
        HENOSIS_VAPID_PUBLIC_KEY: a.publicKey,
        HENOSIS_VAPID_PRIVATE_KEY: a.privateKey,
        HENOSIS_VAPID_SUBJECT: "ftp://nowhere",
      }),
    ).toThrow(/contact/);
    // Without a contact of its own, the address mail comes from stands in.
    expect(
      vapidFrom({
        HENOSIS_VAPID_PUBLIC_KEY: a.publicKey,
        HENOSIS_VAPID_PRIVATE_KEY: a.privateKey,
        HENOSIS_MAIL_FROM: "Henosis <notices@example.com>",
      })?.subject,
    ).toBe("mailto:notices@example.com");
  });

  it("keeps a generated pair beside a folder store, readable by its owner alone, and uses it again", () => {
    const root = mkdtempSync(join(tmpdir(), "henosis-vapid-"));
    try {
      const dir = join(root, "not", "yet");
      const made = vapidFrom({}, dir);
      expect(made?.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
      const file = join(dir, "vapid.json");
      expect(existsSync(file)).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        publicKey: made?.publicKey,
        privateKey: made?.privateKey,
      });
      expect(vapidFrom({}, dir)).toEqual(made);
      // The environment wins over the file.
      const env = generateVapidKeys();
      expect(
        vapidFrom(
          { HENOSIS_VAPID_PUBLIC_KEY: env.publicKey, HENOSIS_VAPID_PRIVATE_KEY: env.privateKey },
          dir,
        )?.publicKey,
      ).toBe(env.publicKey);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the push hosts an endpoint must be on", () => {
  const ok = (url: string, extra: string[] = []) => checkPushEndpoint(url, extra).ok;

  it("allows the push services browsers use, over https, on the usual port", () => {
    expect(PUSH_HOSTS).toEqual([
      "fcm.googleapis.com",
      "updates.push.services.mozilla.com",
      "web.push.apple.com",
      "*.notify.windows.com",
    ]);
    expect(ok("https://fcm.googleapis.com/fcm/send/abc:def")).toBe(true);
    expect(ok("https://updates.push.services.mozilla.com/wpush/v2/gAAAA")).toBe(true);
    expect(ok("https://web.push.apple.com/QOabc")).toBe(true);
    expect(ok("https://wns2-par02p.notify.windows.com/w/?token=abc")).toBe(true);
    expect(ok("https://FCM.googleapis.com/fcm/send/abc")).toBe(true);
  });

  it("refuses every other address, however it is dressed", () => {
    for (const url of [
      "https://example.com/push",
      "https://169.254.169.254/latest/meta-data",
      "https://127.0.0.1/x",
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://fcm.googleapis.com.evil.example/fcm/send/abc",
      "https://evilfcm.googleapis.com/x",
      "https://notify.windows.com/w",
      "https://xnotify.windows.com/w",
      "https://a.notify.windows.com.evil.example/w",
      "https://user:pass@fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com@evil.example/x",
      "file:///etc/passwd",
      "not an address",
      "",
    ])
      expect(ok(url), url).toBe(false);
    const refused = checkPushEndpoint("https://example.com/push");
    expect(refused.ok === false && refused.reason).toMatch(/push services browsers use/);
  });

  it("allows a host the operator added, with its port, and plain http only on this machine", () => {
    expect(
      pushHostsFromEnv({ HENOSIS_PUSH_HOSTS: " Push.Example.com , 127.0.0.1:9000,, " }),
    ).toEqual(["push.example.com", "127.0.0.1:9000"]);
    expect(pushHostsFromEnv({})).toEqual([]);
    const extra = ["push.example.com", "127.0.0.1:9000"];
    expect(ok("https://push.example.com/s/1", extra)).toBe(true);
    expect(ok("http://push.example.com/s/1", extra)).toBe(false);
    expect(ok("https://push.example.com:444/s/1", extra)).toBe(false);
    expect(ok("http://127.0.0.1:9000/push/abc", extra)).toBe(true);
    expect(ok("http://127.0.0.1:9001/push/abc", extra)).toBe(false);
    expect(ok("https://other.example.com/s/1", extra)).toBe(false);
  });
});
