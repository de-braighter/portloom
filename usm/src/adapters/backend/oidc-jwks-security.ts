import {
  createPublicKey,
  createSign,
  createVerify,
  generateKeyPairSync,
  type JsonWebKey as CryptoJwk,
  type KeyObject
} from "node:crypto";
import { createServer, type Server } from "node:http";
import type { PrincipalContext } from "../../kernel/ports.js";
import type { JsonObj } from "../../kernel/skeleton-types.js";

export class OidcSecurityError extends Error {
  constructor(
    public readonly httpStatus: 401 | 403,
    public readonly code:
      | "AUTH_TOKEN_REQUIRED"
      | "INVALID_JWT_SIGNATURE"
      | "JWT_EXPIRED"
      | "JWT_CLAIMS_INVALID"
      | "TENANT_CLAIM_REQUIRED",
    message: string
  ) {
    super(message);
    this.name = "OidcSecurityError";
  }
}

export interface JwksDocument {
  readonly keys: readonly (CryptoJwk & { readonly kid?: string; readonly alg?: string; readonly use?: string })[];
}

export interface OidcVerifierOptions {
  readonly jwksUrl?: string;
  readonly inlineJwks?: JwksDocument;
  readonly expectedIssuer?: string;
  readonly expectedAudience?: string;
  readonly requireTenantClaim?: boolean;
  readonly clockSkewSeconds?: number;
  readonly nowEpochSeconds?: () => number;
  readonly fetchImpl?: typeof globalThis.fetch;
}

export class OidcJwksVerifier {
  private readonly keyCache = new Map<string, KeyObject>();
  private loadedOnce = false;

  constructor(private readonly opts: OidcVerifierOptions) {
    if (!opts.jwksUrl && !opts.inlineJwks) {
      throw new Error("OidcJwksVerifier requires either 'jwksUrl' or 'inlineJwks'");
    }
    if (opts.inlineJwks) {
      this.ingestJwks(opts.inlineJwks);
      this.loadedOnce = true;
    }
  }

  async verifyAuthorizationHeader(authHeader: string | string[] | undefined): Promise<PrincipalContext> {
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      throw new OidcSecurityError(
        401,
        "AUTH_TOKEN_REQUIRED",
        "Missing or malformed 'Authorization: Bearer <jwt>' header"
      );
    }
    const token = authHeader.slice("Bearer ".length).trim();
    return this.verifyToken(token);
  }

  async verifyToken(token: string): Promise<PrincipalContext> {
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw new OidcSecurityError(401, "INVALID_JWT_SIGNATURE", "Malformed JWT compact serialization");
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

    let header: JsonObj;
    let claims: JsonObj;
    try {
      header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as JsonObj;
      claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as JsonObj;
    } catch {
      throw new OidcSecurityError(401, "INVALID_JWT_SIGNATURE", "Invalid base64url JSON in JWT");
    }

    // Strict algorithm allowlist: prevent 'none' and HS256 public-key confusion attacks
    if (header["alg"] !== "RS256") {
      throw new OidcSecurityError(
        401,
        "INVALID_JWT_SIGNATURE",
        `Unsupported JWT alg '${String(header["alg"])}'; only RS256 is permitted`
      );
    }

    const kid = typeof header["kid"] === "string" ? header["kid"] : "default";
    const pubKey = await this.resolvePublicKey(kid);

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const signatureValid = verifier.verify(pubKey, Buffer.from(sigB64, "base64url"));
    if (!signatureValid) {
      throw new OidcSecurityError(401, "INVALID_JWT_SIGNATURE", "RS256 JWT signature verification failed");
    }

    const nowSec = this.opts.nowEpochSeconds
      ? this.opts.nowEpochSeconds()
      : Math.floor(Date.now() / 1000);
    const skew = this.opts.clockSkewSeconds ?? 5;

    if (typeof claims["exp"] === "number" && nowSec > claims["exp"] + skew) {
      throw new OidcSecurityError(401, "JWT_EXPIRED", "JWT token has expired");
    }
    if (typeof claims["nbf"] === "number" && nowSec + skew < claims["nbf"]) {
      throw new OidcSecurityError(401, "JWT_CLAIMS_INVALID", "JWT token is not yet valid (nbf)");
    }
    if (this.opts.expectedIssuer && claims["iss"] !== this.opts.expectedIssuer) {
      throw new OidcSecurityError(
        401,
        "JWT_CLAIMS_INVALID",
        `JWT issuer '${String(claims["iss"])}' does not match expected '${this.opts.expectedIssuer}'`
      );
    }
    if (this.opts.expectedAudience) {
      const aud = claims["aud"];
      const audMatch = Array.isArray(aud)
        ? aud.includes(this.opts.expectedAudience)
        : aud === this.opts.expectedAudience;
      if (!audMatch) {
        throw new OidcSecurityError(401, "JWT_CLAIMS_INVALID", "JWT audience mismatch");
      }
    }

    const subject = typeof claims["sub"] === "string" ? claims["sub"] : "";
    if (!subject) {
      throw new OidcSecurityError(401, "JWT_CLAIMS_INVALID", "JWT is missing 'sub' claim");
    }

    const roles = extractRolesFromClaims(claims);
    const tenantId =
      typeof claims["tenantId"] === "string"
        ? claims["tenantId"]
        : typeof claims["tenant_id"] === "string"
          ? claims["tenant_id"]
          : typeof claims["tid"] === "string"
            ? claims["tid"]
            : undefined;

    if (this.opts.requireTenantClaim && (!tenantId || tenantId.trim() === "")) {
      throw new OidcSecurityError(
        403,
        "TENANT_CLAIM_REQUIRED",
        "Mandatory tenantId claim is missing from JWT"
      );
    }

    return {
      subject,
      roles,
      tenantId,
      claims
    };
  }

  private async resolvePublicKey(kid: string): Promise<KeyObject> {
    if (!this.loadedOnce && this.opts.jwksUrl) {
      await this.refreshRemoteJwks();
    }
    let key = this.keyCache.get(kid);
    if (!key && this.opts.jwksUrl) {
      // Key rotation support: refresh JWKS once when an unknown kid arrives
      await this.refreshRemoteJwks();
      key = this.keyCache.get(kid);
    }
    if (!key) {
      throw new OidcSecurityError(401, "INVALID_JWT_SIGNATURE", `Unknown JWKS key id '${kid}'`);
    }
    return key;
  }

  private async refreshRemoteJwks(): Promise<void> {
    const fetchFn = this.opts.fetchImpl ?? globalThis.fetch;
    const res = await fetchFn(this.opts.jwksUrl!);
    if (!res.ok) {
      throw new OidcSecurityError(401, "INVALID_JWT_SIGNATURE", `Failed to fetch JWKS (${res.status})`);
    }
    const doc = (await res.json()) as JwksDocument;
    this.ingestJwks(doc);
    this.loadedOnce = true;
  }

  private ingestJwks(doc: JwksDocument): void {
    for (const jwk of doc.keys ?? []) {
      if (jwk.kty !== "RSA") continue;
      const keyObj = createPublicKey({ key: jwk, format: "jwk" });
      this.keyCache.set(jwk.kid ?? "default", keyObj);
    }
  }
}

function extractRolesFromClaims(claims: JsonObj): string[] {
  const roles = new Set<string>();
  if (Array.isArray(claims["roles"])) {
    for (const r of claims["roles"]) if (typeof r === "string") roles.add(r);
  }
  const realmAccess = claims["realm_access"] as JsonObj | undefined;
  if (Array.isArray(realmAccess?.["roles"])) {
    for (const r of realmAccess["roles"]) if (typeof r === "string") roles.add(r);
  }
  if (typeof claims["scope"] === "string") {
    for (const s of claims["scope"].split(/\s+/)) if (s) roles.add(s);
  }
  return [...roles];
}

// --- Local RS256 OIDC Test & Dev Issuer ---
export class LocalRs256JwtIssuer {
  private readonly privateKey: KeyObject;
  private readonly publicJwk: CryptoJwk & { kid: string; alg: string; use: string };
  private server?: Server;

  constructor(
    public readonly kid = "usm-rs256-k1",
    public readonly issuer = "https://idp.portloom.local"
  ) {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = pair.privateKey;
    const exported = pair.publicKey.export({ format: "jwk" });
    this.publicJwk = {
      ...exported,
      kid,
      alg: "RS256",
      use: "sig"
    };
  }

  getJwks(): JwksDocument {
    return { keys: [this.publicJwk] };
  }

  signJwt(input: {
    readonly sub: string;
    readonly roles?: readonly string[];
    readonly tenantId?: string;
    readonly aud?: string;
    readonly iss?: string;
    readonly expOffsetSeconds?: number;
    readonly extraClaims?: JsonObj;
  }): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", kid: this.kid };
    const payload: JsonObj = {
      iss: input.iss ?? this.issuer,
      sub: input.sub,
      iat: nowSec,
      exp: nowSec + (input.expOffsetSeconds ?? 3600),
      ...(input.aud ? { aud: input.aud } : {}),
      ...(input.roles ? { roles: input.roles } : {}),
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      ...(input.extraClaims ?? {})
    };
    const hB64 = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
    const pB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${hB64}.${pB64}`);
    signer.end();
    const sigB64 = signer.sign(this.privateKey).toString("base64url");
    return `${hB64}.${pB64}.${sigB64}`;
  }

  async startJwksServer(host = "127.0.0.1"): Promise<{ readonly jwksUrl: string; readonly close: () => Promise<void> }> {
    this.server = createServer((req, res) => {
      if (req.url === "/.well-known/jwks.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(this.getJwks()));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resP, rejP) => {
      this.server!.once("error", rejP);
      this.server!.listen(0, host, () => resP());
    });
    const addr = this.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    return {
      jwksUrl: `http://${host}:${port}/.well-known/jwks.json`,
      close: async () => {
        this.server?.closeAllConnections();
        await new Promise<void>((r, j) => this.server!.close((e) => (e ? j(e) : r())));
      }
    };
  }
}
