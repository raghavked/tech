/**
 * A stub OpenID Connect issuer on 127.0.0.1 for the tests of directory sync and of revocation:
 * a discovery document, a key set, tokens signed with its key, logout tokens for the
 * back-channel, and a token introspection endpoint (RFC 7662) that says a token is inactive
 * once the test revoked it. The same shape as the provider in auth.test.ts, with those added.
 */
import { createServer, type Server } from "node:http";
import { type CryptoKey, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";

export const STUB_CLIENT_ID = "henosis-web";
export const STUB_CLIENT_SECRET = "stub-introspection-secret";

export class StubIssuer {
  issuer = "";
  /** Whether discovery names an introspection endpoint. */
  introspection = true;
  /** Tokens the provider no longer stands behind. */
  readonly revoked = new Set<string>();
  /** How many times the introspection endpoint was asked, and with which credentials. */
  introspected = 0;
  lastAuthorization: string | null = null;
  /** Make the introspection endpoint fail, as a provider that is down does. */
  down = false;
  private http: Server | null = null;
  private key!: { privateKey: CryptoKey; publicJwk: JWK };
  private stranger!: CryptoKey;
  readonly kid = "k1";

  async start(): Promise<void> {
    const pair = await generateKeyPair("RS256");
    const other = await generateKeyPair("RS256");
    this.stranger = other.privateKey;
    this.key = { privateKey: pair.privateKey, publicJwk: await exportJWK(pair.publicKey) };
    this.http = createServer((req, res) => {
      const reply = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/.well-known/openid-configuration")
        return reply({
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/keys`,
          end_session_endpoint: `${this.issuer}/logout`,
          backchannel_logout_supported: true,
          backchannel_logout_session_supported: true,
          ...(this.introspection ? { introspection_endpoint: `${this.issuer}/introspect` } : {}),
        });
      if (req.url === "/keys")
        return reply({
          keys: [{ ...this.key.publicJwk, kid: this.kid, alg: "RS256", use: "sig" }],
        });
      if (req.url === "/introspect" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          this.introspected += 1;
          this.lastAuthorization = req.headers.authorization ?? null;
          if (this.down) return reply({ error: "server_error" }, 503);
          const expected = `Basic ${Buffer.from(`${STUB_CLIENT_ID}:${STUB_CLIENT_SECRET}`).toString("base64")}`;
          if (req.headers.authorization !== expected)
            return reply({ error: "invalid_client" }, 401);
          const token = new URLSearchParams(Buffer.concat(chunks).toString("utf8")).get("token");
          reply({ active: Boolean(token) && !this.revoked.has(token as string) });
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => this.http?.listen(0, "127.0.0.1", () => r()));
    const addr = this.http.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    this.issuer = `http://127.0.0.1:${port}`;
  }

  async token(
    claims: Record<string, unknown>,
    opts: {
      audience?: string;
      expiresIn?: string;
      issuer?: string;
      strangerKey?: boolean;
      /** Seconds ago the token says it was issued; now when absent. */
      issuedAgo?: number;
    } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: this.kid })
      .setIssuer(opts.issuer ?? this.issuer)
      .setAudience(opts.audience ?? STUB_CLIENT_ID)
      .setIssuedAt(now - (opts.issuedAgo ?? 0))
      .setExpirationTime(opts.expiresIn ? opts.expiresIn : now + 600)
      .sign(opts.strangerKey ? this.stranger : this.key.privateKey);
  }

  /** A logout token (OpenID Connect Back-Channel Logout 1.0, 2.4) for a person, a session, or both. */
  async logoutToken(
    who: { sub?: string; sid?: string },
    opts: {
      audience?: string;
      strangerKey?: boolean;
      /** Leave the logout event out, or add a nonce: either makes it no logout token. */
      noEvent?: boolean;
      nonce?: string;
      jti?: string;
      issuedAt?: number;
    } = {},
  ): Promise<string> {
    const jwt = new SignJWT({
      ...(who.sub ? { sub: who.sub } : {}),
      ...(who.sid ? { sid: who.sid } : {}),
      ...(opts.noEvent
        ? {}
        : { events: { "http://schemas.openid.net/event/backchannel-logout": {} } }),
      ...(opts.nonce ? { nonce: opts.nonce } : {}),
      jti: opts.jti ?? Math.random().toString(36).slice(2),
    })
      .setProtectedHeader({ alg: "RS256", kid: this.kid, typ: "logout+jwt" })
      .setIssuer(this.issuer)
      .setAudience(opts.audience ?? STUB_CLIENT_ID)
      .setExpirationTime("2m");
    if (opts.issuedAt !== undefined) jwt.setIssuedAt(opts.issuedAt);
    else jwt.setIssuedAt();
    return jwt.sign(opts.strangerKey ? this.stranger : this.key.privateKey);
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
  }
}
