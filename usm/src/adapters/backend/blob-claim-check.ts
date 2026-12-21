import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { generateUuidV7 } from "./runtime-context.js";

export interface BlobClaimReference {
  readonly blobId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly uploadedBy: string;
  readonly uploadedAt: string;
}

export type BlobErrorCode =
  | "BLOB_TOO_LARGE"
  | "BLOB_MIME_FORBIDDEN"
  | "BLOB_NOT_FOUND"
  | "BLOB_TOKEN_INVALID"
  | "BLOB_TOKEN_EXPIRED"
  | "BLOB_INTEGRITY_MISMATCH";

export class BlobStorageError extends Error {
  constructor(
    public readonly code: BlobErrorCode,
    public readonly httpStatus: number,
    message: string
  ) {
    super(message);
    this.name = "BlobStorageError";
  }
}

export interface BlobStageUploadInput {
  readonly filename: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly uploadedBy: string;
  readonly nowIso?: string;
}

export interface BlobClaimCheckPort {
  stageUpload(input: BlobStageUploadInput): Promise<BlobClaimReference>;
  createPreSignedDownloadToken(blobId: string, expiresAtEpochSeconds: number): string;
  downloadWithToken(
    token: string,
    nowEpochSeconds?: number
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }>;
  deleteBlob(blobId: string): Promise<boolean>;
}

export interface BlobClaimCheckOptions {
  readonly signingSecret: string;
  readonly maxBytes?: number;
  readonly allowedMimeTypes?: readonly string[];
}

const DEFAULT_MAX_BLOB_BYTES = 25 * 1024 * 1024; // 25 MiB

function sanitizeFilename(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "attachment.bin";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "attachment.bin";
}

function computeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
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

function validateUploadConstraints(
  input: BlobStageUploadInput,
  maxBytes: number,
  allowedMimes: ReadonlySet<string> | undefined
): void {
  if (input.bytes.byteLength > maxBytes) {
    throw new BlobStorageError(
      "BLOB_TOO_LARGE",
      413,
      `Binary upload size (${input.bytes.byteLength} bytes) exceeds maximum allowed ${maxBytes} bytes`
    );
  }
  const normalizedMime = input.mimeType.trim().toLowerCase();
  if (!normalizedMime || (allowedMimes && !allowedMimes.has(normalizedMime))) {
    throw new BlobStorageError(
      "BLOB_MIME_FORBIDDEN",
      415,
      `MIME type '${input.mimeType}' is not permitted by blob storage policy`
    );
  }
}

export class InMemoryBlobClaimCheckAdapter implements BlobClaimCheckPort {
  private readonly store = new Map<
    string,
    { readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }
  >();
  private readonly maxBytes: number;
  private readonly allowedMimes?: ReadonlySet<string>;
  private readonly secret: string;

  constructor(options: BlobClaimCheckOptions) {
    if (!options.signingSecret || options.signingSecret.length < 16) {
      throw new Error("BlobClaimCheckAdapter requires a signingSecret of at least 16 characters");
    }
    this.secret = options.signingSecret;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BLOB_BYTES;
    this.allowedMimes = options.allowedMimeTypes
      ? new Set(options.allowedMimeTypes.map((m) => m.trim().toLowerCase()))
      : undefined;
  }

  async stageUpload(input: BlobStageUploadInput): Promise<BlobClaimReference> {
    validateUploadConstraints(input, this.maxBytes, this.allowedMimes);
    const blobId = generateUuidV7();
    const copy = new Uint8Array(input.bytes);
    const metadata: BlobClaimReference = {
      blobId,
      filename: sanitizeFilename(input.filename),
      mimeType: input.mimeType.trim().toLowerCase(),
      sizeBytes: copy.byteLength,
      sha256: computeSha256Hex(copy),
      uploadedBy: input.uploadedBy,
      uploadedAt: input.nowIso ?? new Date().toISOString()
    };
    this.store.set(blobId, { metadata, bytes: copy });
    return metadata;
  }

  createPreSignedDownloadToken(blobId: string, expiresAtEpochSeconds: number): string {
    return signTokenPayload(this.secret, blobId, expiresAtEpochSeconds);
  }

  async downloadWithToken(
    token: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }> {
    const { blobId } = verifySignedToken(this.secret, token, nowEpochSeconds);
    const entry = this.store.get(blobId);
    if (!entry) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' not found`);
    }
    if (computeSha256Hex(entry.bytes) !== entry.metadata.sha256) {
      throw new BlobStorageError(
        "BLOB_INTEGRITY_MISMATCH",
        500,
        `SHA-256 checksum mismatch for blob '${blobId}'`
      );
    }
    return {
      metadata: entry.metadata,
      bytes: new Uint8Array(entry.bytes)
    };
  }

  async deleteBlob(blobId: string): Promise<boolean> {
    return this.store.delete(blobId);
  }
}

export class LocalFsBlobClaimCheckAdapter implements BlobClaimCheckPort {
  private readonly rootDir: string;
  private readonly maxBytes: number;
  private readonly allowedMimes?: ReadonlySet<string>;
  private readonly secret: string;

  constructor(rootDirectory: string, options: BlobClaimCheckOptions) {
    if (!options.signingSecret || options.signingSecret.length < 16) {
      throw new Error("BlobClaimCheckAdapter requires a signingSecret of at least 16 characters");
    }
    this.rootDir = resolve(rootDirectory);
    this.secret = options.signingSecret;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BLOB_BYTES;
    this.allowedMimes = options.allowedMimeTypes
      ? new Set(options.allowedMimeTypes.map((m) => m.trim().toLowerCase()))
      : undefined;
  }

  async stageUpload(input: BlobStageUploadInput): Promise<BlobClaimReference> {
    validateUploadConstraints(input, this.maxBytes, this.allowedMimes);
    await mkdir(this.rootDir, { recursive: true });
    const blobId = generateUuidV7();
    const metadata: BlobClaimReference = {
      blobId,
      filename: sanitizeFilename(input.filename),
      mimeType: input.mimeType.trim().toLowerCase(),
      sizeBytes: input.bytes.byteLength,
      sha256: computeSha256Hex(input.bytes),
      uploadedBy: input.uploadedBy,
      uploadedAt: input.nowIso ?? new Date().toISOString()
    };

    const { binPath, metaPath } = this.resolveSafePaths(blobId);
    await writeFile(binPath, input.bytes);
    await writeFile(metaPath, JSON.stringify(metadata), "utf8");
    return metadata;
  }

  createPreSignedDownloadToken(blobId: string, expiresAtEpochSeconds: number): string {
    return signTokenPayload(this.secret, blobId, expiresAtEpochSeconds);
  }

  async downloadWithToken(
    token: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }> {
    const { blobId } = verifySignedToken(this.secret, token, nowEpochSeconds);
    const { binPath, metaPath } = this.resolveSafePaths(blobId);
    let metaRaw: string;
    let bytesBuf: Buffer;
    try {
      [metaRaw, bytesBuf] = await Promise.all([
        readFile(metaPath, "utf8"),
        readFile(binPath)
      ]);
    } catch {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' not found`);
    }
    const metadata = JSON.parse(metaRaw) as BlobClaimReference;
    const bytes = new Uint8Array(bytesBuf);
    if (computeSha256Hex(bytes) !== metadata.sha256) {
      throw new BlobStorageError(
        "BLOB_INTEGRITY_MISMATCH",
        500,
        `SHA-256 checksum mismatch for blob '${blobId}'`
      );
    }
    return { metadata, bytes };
  }

  async deleteBlob(blobId: string): Promise<boolean> {
    const { binPath, metaPath } = this.resolveSafePaths(blobId);
    try {
      await Promise.all([rm(binPath), rm(metaPath)]);
      return true;
    } catch {
      return false;
    }
  }

  private resolveSafePaths(blobId: string): { readonly binPath: string; readonly metaPath: string } {
    if (!/^[a-zA-Z0-9_-]+$/.test(blobId)) {
      throw new BlobStorageError("BLOB_TOKEN_INVALID", 403, "Illegal blob identifier");
    }
    const prefix = this.rootDir.endsWith(sep) ? this.rootDir : this.rootDir + sep;
    const binPath = resolve(this.rootDir, `${blobId}.bin`);
    const metaPath = resolve(this.rootDir, `${blobId}.meta.json`);
    if (
      !binPath.toLowerCase().startsWith(prefix.toLowerCase()) ||
      !metaPath.toLowerCase().startsWith(prefix.toLowerCase())
    ) {
      throw new BlobStorageError("BLOB_TOKEN_INVALID", 403, "Path traversal rejected");
    }
    return { binPath, metaPath };
  }
}
