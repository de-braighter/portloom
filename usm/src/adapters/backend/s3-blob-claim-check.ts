import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { JsonObj } from "../../kernel/skeleton-types.js";
import { generateUuidV7 } from "./runtime-context.js";
import {
  BlobStorageError,
  sanitizeDocumentFilename,
  type BlobClaimCheckOptions,
  type BlobClaimCheckPort,
  type BlobClaimReference,
  type BlobReadOptions,
  type BlobStageUploadInput
} from "./blob-claim-check.js";

export interface S3CompatibleBlobAdapterOptions extends BlobClaimCheckOptions {
  /** Base endpoint URL, e.g. 'https://s3.eu-central-1.amazonaws.com' or 'http://minio.default.svc:9000' */
  readonly endpoint: string;
  /** AWS / S3 signing region, e.g. 'eu-central-1' or 'us-east-1' */
  readonly region: string;
  /** Target S3 bucket name */
  readonly bucket: string;
  /** AWS / MinIO Access Key ID */
  readonly accessKeyId: string;
  /** AWS / MinIO Secret Access Key */
  readonly secretAccessKey: string;
  /** Optional STS / IRSA temporary session token (`x-amz-security-token`) */
  readonly sessionToken?: string;
  /** Object key prefix inside bucket (defaults to `'usm-blobs/'`) */
  readonly keyPrefix?: string;
  /** Use path-style addressing (`<endpoint>/<bucket>/<key>`). Defaults to `true` for MinIO/K8s compatibility. */
  readonly forcePathStyle?: boolean;
  /** Optional hardware/cloud S3 Object Lock mode applied whenever a blob is WORM-locked */
  readonly objectLockMode?: "COMPLIANCE" | "GOVERNANCE";
  /** Retention window in days when `objectLockMode` is enabled (defaults to `3650` = 10 years) */
  readonly objectLockRetentionDays?: number;
  /** Optional custom fetch implementation (for custom TLS agents or deterministic unit tests) */
  readonly fetchImpl?: typeof globalThis.fetch;
  /** Optional deterministic clock override for SigV4 signing tests */
  readonly nowDate?: () => Date;
}

const DEFAULT_MAX_BLOB_BYTES = 25 * 1024 * 1024; // 25 MiB

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function md5Base64(data: Uint8Array | string): string {
  return createHash("md5").update(data).digest("base64");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function deriveAwsSigV4Key(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string
): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function formatAmzTimestamps(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso, // YYYYMMDD'T'HHMMSS'Z'
    dateStamp: iso.slice(0, 8) // YYYYMMDD
  };
}

function rfc3986Encode(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function canonicalizeUriPath(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname
    .split("/")
    .map((seg) => rfc3986Encode(decodeURIComponent(seg)))
    .join("/");
}

function canonicalizeQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<readonly [string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    pairs.push([rfc3986Encode(k), rfc3986Encode(v)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function signTokenPayload(secret: string, blobId: string, expEpochSeconds: number): string {
  const payloadB64 = Buffer.from(
    JSON.stringify({ blobId, exp: expEpochSeconds }),
    "utf8"
  ).toString("base64url");
  const sigB64 = createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sigB64}`;
}

function verifySignedToken(
  secret: string,
  token: string,
  nowEpochSeconds: number
): { readonly blobId: string } {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new BlobStorageError("BLOB_TOKEN_INVALID", 403, "Malformed pre-signed blob token");
  }
  const [payloadB64, providedSigB64] = parts;
  const expectedSigBuf = createHmac("sha256", secret).update(payloadB64).digest();
  let providedSigBuf: Buffer;
  try {
    providedSigBuf = Buffer.from(providedSigB64, "base64url");
  } catch {
    throw new BlobStorageError("BLOB_TOKEN_INVALID", 403, "Invalid pre-signed token encoding");
  }
  if (
    providedSigBuf.byteLength !== expectedSigBuf.byteLength ||
    !timingSafeEqual(providedSigBuf, expectedSigBuf)
  ) {
    throw new BlobStorageError("BLOB_TOKEN_INVALID", 403, "Invalid pre-signed blob signature");
  }
  let parsed: { readonly blobId?: unknown; readonly exp?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      readonly blobId?: unknown;
      readonly exp?: unknown;
    };
  } catch {
    throw new BlobStorageError("BLOB_TOKEN_INVALID", 403, "Corrupt pre-signed token payload");
  }
  if (typeof parsed.blobId !== "string" || typeof parsed.exp !== "number") {
    throw new BlobStorageError("BLOB_TOKEN_INVALID", 403, "Incomplete pre-signed token claims");
  }
  if (nowEpochSeconds > parsed.exp) {
    throw new BlobStorageError("BLOB_TOKEN_EXPIRED", 403, "Pre-signed blob download token expired");
  }
  return { blobId: parsed.blobId };
}

/**
 * Cloud-Ready Zero-Dependency S3 / MinIO / Ceph Object-Storage Claim-Check Adapter.
 *
 * - Pure Node 24 (`node:crypto` + `fetch`) AWS Signature Version 4 (`AWS4-HMAC-SHA256`) signing
 *   with STS/IRSA session-token support (`x-amz-security-token`), path-style & virtual-hosted URLs,
 *   and presigned S3 query-string URLs (`createPresignedS3DownloadUrl`).
 * - Stores raw binary objects (`<prefix><blobId>.bin`) alongside full JSON metadata sidecars
 *   (`<prefix><blobId>.meta.json`) so OCR `extractedMeta` and UTF-8 filenames never hit S3's 2 KB ASCII header cap.
 * - Supports native S3 Object Lock (`COMPLIANCE` / `GOVERNANCE` retention headers + `?retention` PUT)
 *   on WORM legal-hold freezes (`frozenFields` / `wormLock: true`).
 */
export class S3CompatibleBlobClaimCheckAdapter implements BlobClaimCheckPort {
  private readonly maxBytes: number;
  private readonly allowedMimes: ReadonlySet<string> | null;
  private readonly keyPrefix: string;
  private readonly forcePathStyle: boolean;
  private readonly retentionDays: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly clock: () => Date;

  constructor(private readonly options: S3CompatibleBlobAdapterOptions) {
    if (!options.signingSecret || options.signingSecret.length < 16) {
      throw new Error("S3CompatibleBlobClaimCheckAdapter requires a signingSecret of >= 16 chars");
    }
    if (!options.endpoint || !options.bucket || !options.region) {
      throw new Error("S3CompatibleBlobClaimCheckAdapter requires endpoint, region, and bucket");
    }
    if (!options.accessKeyId || !options.secretAccessKey) {
      throw new Error("S3CompatibleBlobClaimCheckAdapter requires accessKeyId and secretAccessKey");
    }
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BLOB_BYTES;
    this.allowedMimes = options.allowedMimeTypes
      ? new Set(options.allowedMimeTypes.map((m) => m.toLowerCase()))
      : null;
    const rawPrefix = options.keyPrefix ?? "usm-blobs/";
    this.keyPrefix = rawPrefix === "" || rawPrefix.endsWith("/") ? rawPrefix : `${rawPrefix}/`;
    this.forcePathStyle = options.forcePathStyle ?? true;
    this.retentionDays = Math.max(1, options.objectLockRetentionDays ?? 3650);
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
    this.clock = options.nowDate ?? (() => new Date());
  }

  async stageUpload(input: BlobStageUploadInput): Promise<BlobClaimReference> {
    const effectiveMaxBytes = input.maxBytesOverride ?? this.maxBytes;
    if (input.bytes.byteLength > effectiveMaxBytes) {
      throw new BlobStorageError(
        "BLOB_TOO_LARGE",
        413,
        `Uploaded file (${input.bytes.byteLength} bytes) exceeds maximum limit (${effectiveMaxBytes} bytes)`
      );
    }
    const normalizedMime = input.mimeType.toLowerCase();
    const effectiveAllowed = input.allowedMimeTypesOverride
      ? new Set(input.allowedMimeTypesOverride.map((m) => m.toLowerCase()))
      : this.allowedMimes;
    if (effectiveAllowed && !effectiveAllowed.has(normalizedMime)) {
      throw new BlobStorageError(
        "BLOB_MIME_FORBIDDEN",
        415,
        `MIME type '${input.mimeType}' is not permitted`
      );
    }

    const blobId = `blob_${generateUuidV7().replace(/-/g, "")}`;
    const sha256 = sha256Hex(input.bytes);
    const ref: BlobClaimReference = {
      blobId,
      filename: sanitizeDocumentFilename(input.filename),
      mimeType: normalizedMime,
      sizeBytes: input.bytes.byteLength,
      sha256,
      scanStatus: input.initialScanStatus ?? "CLEAN",
      uploadedBy: input.uploadedBy,
      uploadedAt: input.nowIso ?? this.clock().toISOString(),
      ...(input.wormLocked !== undefined ? { wormLocked: input.wormLocked } : {}),
      ...(input.templateId ? { templateId: input.templateId } : {})
    };

    const binHeaders: Record<string, string> = {
      "content-type": normalizedMime,
      "x-amz-meta-sha256": sha256,
      "x-amz-meta-scan-status": ref.scanStatus,
      "x-amz-meta-worm-locked": String(Boolean(ref.wormLocked))
    };
    if (ref.wormLocked && this.options.objectLockMode) {
      binHeaders["x-amz-object-lock-mode"] = this.options.objectLockMode;
      binHeaders["x-amz-object-lock-retain-until-date"] = this.computeRetainUntilIso();
      binHeaders["content-md5"] = md5Base64(input.bytes);
    }

    await this.sendSignedS3Request("PUT", this.binObjectKey(blobId), {
      body: input.bytes,
      payloadSha256: sha256,
      headers: binHeaders
    });
    await this.writeMetadataSidecar(ref);

    return ref;
  }

  async getMetadata(blobId: string): Promise<BlobClaimReference | null> {
    this.assertSafeBlobId(blobId);
    const resp = await this.sendSignedS3Request("GET", this.metaObjectKey(blobId), {
      allowNotFound: true
    });
    if (resp.status === 404) return null;
    const text = new TextDecoder().decode(resp.bytes);
    return JSON.parse(text) as BlobClaimReference;
  }

  async readVerifiedBytes(
    blobId: string,
    options?: BlobReadOptions
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }> {
    const meta = await this.getMetadata(blobId);
    if (!meta) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' does not exist in S3`);
    }
    if (meta.scanStatus === "QUARANTINED") {
      throw new BlobStorageError(
        "BLOB_QUARANTINED",
        423,
        `Blob '${blobId}' failed malware scan and is quarantined`
      );
    }
    if (meta.scanStatus === "PENDING_SCAN" && !options?.allowPendingScan) {
      throw new BlobStorageError(
        "BLOB_SCAN_PENDING",
        409,
        `Blob '${blobId}' is awaiting asynchronous security scan`
      );
    }

    const binResp = await this.sendSignedS3Request("GET", this.binObjectKey(blobId), {
      allowNotFound: true
    });
    if (binResp.status === 404) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Binary object for '${blobId}' missing in S3`);
    }

    const actualSha = sha256Hex(binResp.bytes);
    const expectedSha = options?.expectedSha256 ?? meta.sha256;
    if (actualSha !== meta.sha256 || actualSha !== expectedSha) {
      throw new BlobStorageError(
        "BLOB_INTEGRITY_MISMATCH",
        500,
        `SHA-256 integrity mismatch for S3 blob '${blobId}'`
      );
    }

    return { metadata: meta, bytes: binResp.bytes };
  }

  async updateScanStatus(
    blobId: string,
    update: { readonly scanStatus: "CLEAN" | "QUARANTINED"; readonly extractedMeta?: JsonObj }
  ): Promise<BlobClaimReference> {
    const meta = await this.getMetadata(blobId);
    if (!meta) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' does not exist in S3`);
    }
    const updated: BlobClaimReference = {
      ...meta,
      scanStatus: update.scanStatus,
      ...(update.extractedMeta !== undefined
        ? { extractedMeta: structuredClone(update.extractedMeta) }
        : {})
    };
    await this.writeMetadataSidecar(updated);
    return updated;
  }

  async lockWorm(blobId: string): Promise<BlobClaimReference> {
    const meta = await this.getMetadata(blobId);
    if (!meta) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' does not exist in S3`);
    }
    if (meta.wormLocked) return meta;

    if (this.options.objectLockMode) {
      const retainUntil = this.computeRetainUntilIso();
      const retentionXml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Retention xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<Mode>${this.options.objectLockMode}</Mode>` +
        `<RetainUntilDate>${retainUntil}</RetainUntilDate>` +
        `</Retention>`;
      const xmlBytes = new Uint8Array(Buffer.from(retentionXml, "utf8"));
      await this.sendSignedS3Request("PUT", this.binObjectKey(blobId), {
        query: { retention: "" },
        body: xmlBytes,
        headers: {
          "content-type": "application/xml",
          "content-md5": md5Base64(xmlBytes)
        }
      });
    }

    const locked: BlobClaimReference = { ...meta, wormLocked: true };
    await this.writeMetadataSidecar(locked);
    return locked;
  }

  createPreSignedDownloadToken(blobId: string, expiresAtEpochSeconds: number): string {
    return signTokenPayload(this.options.signingSecret, blobId, expiresAtEpochSeconds);
  }

  /**
   * Generates a native AWS SigV4 Query-String Presigned `GET` URL (`X-Amz-Signature`)
   * for direct browser or downstream system streaming from S3 / MinIO.
   */
  createPresignedS3DownloadUrl(blobId: string, expiresInSeconds = 300): string {
    this.assertSafeBlobId(blobId);
    const clampedExpiry = Math.max(1, Math.min(604800, Math.trunc(expiresInSeconds)));
    const url = this.buildObjectUrl(this.binObjectKey(blobId));
    const { amzDate, dateStamp } = formatAmzTimestamps(this.clock());
    const credentialScope = `${dateStamp}/${this.options.region}/s3/aws4_request`;

    url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
    url.searchParams.set("X-Amz-Credential", `${this.options.accessKeyId}/${credentialScope}`);
    url.searchParams.set("X-Amz-Date", amzDate);
    url.searchParams.set("X-Amz-Expires", String(clampedExpiry));
    if (this.options.sessionToken) {
      url.searchParams.set("X-Amz-Security-Token", this.options.sessionToken);
    }
    url.searchParams.set("X-Amz-SignedHeaders", "host");

    const canonicalRequest = [
      "GET",
      canonicalizeUriPath(url.pathname),
      canonicalizeQueryString(url.searchParams),
      `host:${url.host}\n`,
      "host",
      "UNSIGNED-PAYLOAD"
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest)
    ].join("\n");

    const signingKey = deriveAwsSigV4Key(
      this.options.secretAccessKey,
      dateStamp,
      this.options.region,
      "s3"
    );
    const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
    url.searchParams.set("X-Amz-Signature", signature);
    return url.toString();
  }

  async downloadWithToken(
    token: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }> {
    const { blobId } = verifySignedToken(this.options.signingSecret, token, nowEpochSeconds);
    return this.readVerifiedBytes(blobId);
  }

  async deleteBlob(blobId: string): Promise<boolean> {
    const meta = await this.getMetadata(blobId);
    if (!meta) return false;
    if (meta.wormLocked) {
      throw new BlobStorageError(
        "BLOB_WORM_LOCKED",
        409,
        `Blob '${blobId}' is protected by WORM legal-hold lock and cannot be deleted`
      );
    }
    await this.sendSignedS3Request("DELETE", this.binObjectKey(blobId), { allowNotFound: true });
    await this.sendSignedS3Request("DELETE", this.metaObjectKey(blobId), { allowNotFound: true });
    return true;
  }

  private assertSafeBlobId(blobId: string): void {
    if (!/^[a-zA-Z0-9_-]+$/.test(blobId)) {
      throw new BlobStorageError("BLOB_TOKEN_INVALID", 403, "Illegal blob identifier");
    }
  }

  private binObjectKey(blobId: string): string {
    return `${this.keyPrefix}${blobId}.bin`;
  }

  private metaObjectKey(blobId: string): string {
    return `${this.keyPrefix}${blobId}.meta.json`;
  }

  private computeRetainUntilIso(): string {
    const ms = this.clock().getTime() + this.retentionDays * 24 * 60 * 60 * 1000;
    return new Date(ms).toISOString();
  }

  private async writeMetadataSidecar(ref: BlobClaimReference): Promise<void> {
    const metaBytes = new Uint8Array(Buffer.from(JSON.stringify(ref, null, 2), "utf8"));
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8"
    };
    if (ref.wormLocked && this.options.objectLockMode) {
      headers["x-amz-object-lock-mode"] = this.options.objectLockMode;
      headers["x-amz-object-lock-retain-until-date"] = this.computeRetainUntilIso();
      headers["content-md5"] = md5Base64(metaBytes);
    }
    await this.sendSignedS3Request("PUT", this.metaObjectKey(ref.blobId), {
      body: metaBytes,
      headers
    });
  }

  private buildObjectUrl(objectKey: string, query?: Readonly<Record<string, string>>): URL {
    const base = new URL(this.options.endpoint);
    const cleanBasePath = base.pathname.replace(/\/+$/, "");
    const cleanKey = objectKey.replace(/^\/+/, "");

    if (this.forcePathStyle) {
      base.pathname = cleanKey
        ? `${cleanBasePath}/${this.options.bucket}/${cleanKey}`
        : `${cleanBasePath}/${this.options.bucket}`;
    } else {
      base.hostname = `${this.options.bucket}.${base.hostname}`;
      base.pathname = cleanKey ? `${cleanBasePath}/${cleanKey}` : cleanBasePath || "/";
    }

    if (query) {
      for (const [k, v] of Object.entries(query)) {
        base.searchParams.set(k, v);
      }
    }
    return base;
  }

  private async sendSignedS3Request(
    method: "GET" | "PUT" | "HEAD" | "DELETE",
    objectKey: string,
    opts?: {
      readonly query?: Readonly<Record<string, string>>;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: Uint8Array;
      readonly payloadSha256?: string;
      readonly allowNotFound?: boolean;
      readonly allowConflict?: boolean;
    }
  ): Promise<{ readonly status: number; readonly bytes: Uint8Array; readonly headers: Headers }> {
    const url = this.buildObjectUrl(objectKey, opts?.query);
    const bodyBytes = opts?.body ?? new Uint8Array(0);
    const payloadHash = opts?.payloadSha256 ?? sha256Hex(bodyBytes);
    const { amzDate, dateStamp } = formatAmzTimestamps(this.clock());
    const credentialScope = `${dateStamp}/${this.options.region}/s3/aws4_request`;

    const lowerHeaders = new Map<string, string>();
    lowerHeaders.set("host", url.host);
    lowerHeaders.set("x-amz-content-sha256", payloadHash);
    lowerHeaders.set("x-amz-date", amzDate);
    if (this.options.sessionToken) {
      lowerHeaders.set("x-amz-security-token", this.options.sessionToken);
    }
    if (opts?.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        lowerHeaders.set(k.toLowerCase(), v.trim());
      }
    }

    const sortedHeaderNames = [...lowerHeaders.keys()].sort();
    const canonicalHeaders = sortedHeaderNames
      .map((h) => `${h}:${lowerHeaders.get(h)!}\n`)
      .join("");
    const signedHeaders = sortedHeaderNames.join(";");

    const canonicalRequest = [
      method,
      canonicalizeUriPath(url.pathname),
      canonicalizeQueryString(url.searchParams),
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest)
    ].join("\n");

    const signingKey = deriveAwsSigV4Key(
      this.options.secretAccessKey,
      dateStamp,
      this.options.region,
      "s3"
    );
    const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.options.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const outgoingHeaders: Record<string, string> = {};
    for (const [k, v] of lowerHeaders.entries()) {
      if (k !== "host") outgoingHeaders[k] = v;
    }
    outgoingHeaders["authorization"] = authorization;

    const resp = await this.fetchFn(url.toString(), {
      method,
      headers: outgoingHeaders,
      ...(method === "PUT" ? { body: Buffer.from(bodyBytes) } : {})
    });

    if (resp.status === 404 && opts?.allowNotFound) {
      return { status: 404, bytes: new Uint8Array(0), headers: resp.headers };
    }
    if (resp.status === 409 && opts?.allowConflict) {
      return { status: 409, bytes: new Uint8Array(0), headers: resp.headers };
    }

    if (method === "DELETE" && resp.status === 403) {
      throw new BlobStorageError(
        "BLOB_WORM_LOCKED",
        409,
        `S3 Object Lock denied deletion of '${objectKey}' (HTTP 403)`
      );
    }

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      throw new Error(
        `S3 ${method} ${url.pathname} failed with HTTP ${resp.status}: ${errBody.slice(0, 300)}`
      );
    }

    const buf = new Uint8Array(await resp.arrayBuffer());
    return { status: resp.status, bytes: buf, headers: resp.headers };
  }

  /**
   * Idempotently creates the target S3 bucket (enabling S3 Object Lock when `objectLockMode` is configured).
   * Treats HTTP 409 (`BucketAlreadyOwnedByYou` / `BucketAlreadyExists`) as idempotent success.
   */
  async ensureBucket(): Promise<void> {
    const bodyXml =
      this.options.region === "us-east-1"
        ? ""
        : `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${this.options.region}</LocationConstraint></CreateBucketConfiguration>`;
    const headers: Record<string, string> = {};
    if (this.options.objectLockMode) {
      headers["x-amz-bucket-object-lock-enabled"] = "true";
    }
    if (bodyXml) {
      headers["content-type"] = "application/xml";
    }
    await this.sendSignedS3Request("PUT", "", {
      ...(bodyXml ? { body: new TextEncoder().encode(bodyXml) } : {}),
      headers,
      allowConflict: true
    });
  }
}
