import { createHmac, createPublicKey, createVerify, timingSafeEqual, type KeyObject } from "node:crypto";
import type { JsonRecord } from "../core/types.js";
import { createForbiddenError, createUnauthorizedError } from "../errors/problem.js";
import type { PathOperation } from "../spec/model.js";

export interface SecurityConfig {
  enabled: boolean;
  jwksUrl: string;
  hmacSecret: string;
}

interface JwkKeyEntry {
  kty?: string;
  kid?: string;
  n?: string;
  e?: string;
}

const JWKS_REFRESH_COOLDOWN_MS = 5000;

function requireHttpJwksUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createUnauthorizedError("JWKS URL must use http:// or https:// scheme");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) {
    throw createUnauthorizedError("JWKS URL must use http:// or https:// scheme");
  }
  return trimmed;
}

/**
 * Verifies RS256 (JWKS) and optional HS256 Bearer JWTs using node:crypto
 * and enforces OpenAPI security scopes.
 */
export class Authenticator {
  private readonly cfg: SecurityConfig;
  private readonly fetchFn: typeof fetch;
  private readonly keys = new Map<string, KeyObject>();
  private lastRefreshMs: number | null = null;
  private refreshInFlight: Promise<void> | null = null;

  public constructor(cfg: SecurityConfig, fetchFn: typeof fetch = globalThis.fetch) {
    this.cfg = cfg;
    this.fetchFn = fetchFn;
  }

  public get enabled(): boolean {
    return this.cfg.enabled;
  }

  private hasVerifier(): boolean {
    return this.cfg.jwksUrl.trim() !== "" || this.cfg.hmacSecret.trim() !== "";
  }

  public async authenticateAndAuthorize(
    op: PathOperation,
    request: Request,
  ): Promise<JsonRecord | null> {
    return this.authenticateOperation(op.operationId, op.hasSecurity, op.requiredScopes, request);
  }

  public async authenticateScopes(
    operationId: string,
    requiredScopes: string[],
    request: Request,
  ): Promise<JsonRecord | null> {
    return this.authenticateOperation(operationId, true, requiredScopes, request);
  }

  private async authenticateOperation(
    operationId: string,
    hasSecurity: boolean,
    requiredScopes: string[],
    request: Request,
  ): Promise<JsonRecord | null> {
    const authHeader = request.headers.get("authorization") ?? "";
    const hasBearer = authHeader.length > 7 && authHeader.slice(0, 7).toLowerCase() === "bearer ";
    const token = hasBearer ? authHeader.slice(7).trim() : "";

    if (!this.cfg.enabled) {
      if (hasBearer && token && this.hasVerifier()) {
        return this.verifyJwt(token);
      }
      return null;
    }

    if (!hasSecurity) {
      if (hasBearer && token && this.hasVerifier()) {
        return this.verifyJwt(token);
      }
      return null;
    }

    if (!hasBearer || !token) {
      throw createUnauthorizedError(
        `Missing Bearer token for secured operation '${operationId}'`,
      );
    }

    const actor = await this.verifyJwt(token);
    const granted = new Set<string>();
    addStrings(granted, actor.scopes);

    for (const required of requiredScopes) {
      if (!granted.has(required)) {
        throw createForbiddenError(required, operationId);
      }
    }
    return actor;
  }

  private async verifyJwt(token: string): Promise<JsonRecord> {
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw createUnauthorizedError("Malformed JWT token");
    }
    const [rawHeader = "", rawPayload = "", rawSig = ""] = parts;
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    let sigBytes: Buffer;
    try {
      header = JSON.parse(decodeBase64Url(rawHeader).toString("utf8")) as Record<string, unknown>;
    } catch {
      throw createUnauthorizedError("Invalid JWT header JSON");
    }
    try {
      claims = JSON.parse(decodeBase64Url(rawPayload).toString("utf8")) as Record<string, unknown>;
    } catch {
      throw createUnauthorizedError("Invalid JWT claims JSON");
    }
    try {
      sigBytes = decodeBase64Url(rawSig);
    } catch {
      throw createUnauthorizedError("Malformed JWT signature");
    }

    const alg = typeof header.alg === "string" ? header.alg : "";
    const kid = typeof header.kid === "string" && header.kid ? header.kid : "default";
    const signingInput = Buffer.from(`${rawHeader}.${rawPayload}`, "utf8");

    if (alg === "RS256") {
      await this.verifyRs256(kid, signingInput, sigBytes);
    } else if (alg === "HS256") {
      this.verifyHs256(signingInput, sigBytes);
    } else {
      throw createUnauthorizedError(`Unsupported JWT alg: ${alg}`);
    }

    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
      throw createUnauthorizedError("JWT token is missing required 'exp' claim");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec > Math.trunc(claims.exp) + 5) {
      throw createUnauthorizedError("JWT token has expired");
    }

    const userId =
      typeof claims.userId === "string" && claims.userId
        ? claims.userId
        : typeof claims.sub === "string" && claims.sub
          ? claims.sub
          : "00000000-0000-0000-0000-000000000001";

    const actor: JsonRecord = { userId };
    for (const field of ["tenantId", "email", "displayName"] as const) {
      if (typeof claims[field] === "string" && claims[field]) {
        actor[field] = claims[field];
      }
    }

    actor.roles = Array.isArray(claims.roles)
      ? claims.roles.filter((r): r is string => typeof r === "string")
      : [];

    if (Array.isArray(claims.scopes)) {
      actor.scopes = claims.scopes.filter((s): s is string => typeof s === "string");
    } else if (typeof claims.scope === "string") {
      actor.scopes = claims.scope.split(/\s+/).filter(Boolean);
    } else {
      actor.scopes = [];
    }

    return actor;
  }

  private verifyHs256(signingInput: Buffer, sigBytes: Buffer): void {
    if (!this.cfg.hmacSecret.trim()) {
      throw createUnauthorizedError("HS256 token presented but no hmac-secret is configured");
    }
    const expected = createHmac("sha256", this.cfg.hmacSecret).update(signingInput).digest();
    if (expected.length !== sigBytes.length || !timingSafeEqual(expected, sigBytes)) {
      throw createUnauthorizedError("Invalid JWT signature");
    }
  }

  private async verifyRs256(kid: string, signingInput: Buffer, sigBytes: Buffer): Promise<void> {
    if (!this.cfg.jwksUrl.trim()) {
      throw createUnauthorizedError("RS256 token presented but no jwks-url is configured");
    }
    const jwksUrl = requireHttpJwksUrl(this.cfg.jwksUrl);
    let pubKey = this.keys.get(kid);
    if (!pubKey) {
      if (this.refreshInFlight) {
        await this.refreshInFlight;
      }
      pubKey = this.keys.get(kid);
      if (!pubKey) {
        const now = Date.now();
        if (this.lastRefreshMs === null || now - this.lastRefreshMs >= JWKS_REFRESH_COOLDOWN_MS) {
          this.lastRefreshMs = now;
          const p = this.refreshJwks(jwksUrl).finally(() => {
            this.refreshInFlight = null;
          });
          this.refreshInFlight = p;
          await p;
          pubKey = this.keys.get(kid);
        }
      }
    }
    if (!pubKey) {
      throw createUnauthorizedError(`Unknown JWK kid: ${kid}`);
    }
    const verifier = createVerify("RSA-SHA256");
    verifier.update(signingInput);
    verifier.end();
    if (!verifier.verify(pubKey, sigBytes)) {
      throw createUnauthorizedError("Invalid JWT signature");
    }
  }

  private async refreshJwks(jwksUrl: string): Promise<void> {
    requireHttpJwksUrl(jwksUrl);
    let response: Response;
    try {
      response = await this.fetchFn(jwksUrl, { signal: AbortSignal.timeout(2000) });
    } catch {
      throw createUnauthorizedError("Failed to fetch JWKS");
    }
    if (!response.ok) {
      throw createUnauthorizedError(`JWKS endpoint returned HTTP ${response.status}`);
    }
    let doc: { keys?: JwkKeyEntry[] };
    try {
      doc = (await response.json()) as { keys?: JwkKeyEntry[] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw createUnauthorizedError(`Failed to parse JWKS JSON: ${msg}`);
    }
    for (const entry of doc.keys ?? []) {
      if (entry.kty !== "RSA" || !entry.n || !entry.e) continue;
      try {
        const keyObject = createPublicKey({
          key: { kty: "RSA", n: entry.n, e: entry.e },
          format: "jwk",
        });
        this.keys.set(entry.kid || "default", keyObject);
      } catch {
        // skip invalid JWK entry
      }
    }
  }
}

function decodeBase64Url(segment: string): Buffer {
  return Buffer.from(segment, "base64url");
}

function addStrings(target: Set<string>, raw: unknown): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (typeof item === "string") target.add(item);
  }
}
