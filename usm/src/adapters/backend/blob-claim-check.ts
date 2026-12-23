import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { getPathValue } from "../../kernel/json-logic.js";
import type { EffectMetadata, EffectOutPort } from "../../kernel/ports.js";
import type {
  ApplicationSkeleton,
  CompiledDocumentTemplatePlan,
  JsonObj
} from "../../kernel/skeleton-types.js";
import { generateUuidV7 } from "./runtime-context.js";

export type DocumentScanStatus = "PENDING_SCAN" | "CLEAN" | "QUARANTINED";

export interface BlobClaimReference {
  readonly blobId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly scanStatus: DocumentScanStatus;
  readonly uploadedBy: string;
  readonly uploadedAt: string;
  readonly wormLocked?: boolean;
  readonly templateId?: string;
  readonly extractedMeta?: JsonObj;
}

export type BlobErrorCode =
  | "BLOB_TOO_LARGE"
  | "BLOB_MIME_FORBIDDEN"
  | "BLOB_NOT_FOUND"
  | "BLOB_TOKEN_INVALID"
  | "BLOB_TOKEN_EXPIRED"
  | "BLOB_INTEGRITY_MISMATCH"
  | "BLOB_QUARANTINED"
  | "BLOB_SCAN_PENDING"
  | "BLOB_WORM_LOCKED";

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
  readonly initialScanStatus?: DocumentScanStatus;
  readonly wormLocked?: boolean;
  readonly templateId?: string;
  readonly maxBytesOverride?: number;
  readonly allowedMimeTypesOverride?: readonly string[];
}

export interface BlobReadOptions {
  readonly expectedSha256?: string;
  readonly allowPendingScan?: boolean;
}

export interface BlobClaimCheckPort {
  stageUpload(input: BlobStageUploadInput): Promise<BlobClaimReference>;
  createPreSignedDownloadToken(blobId: string, expiresAtEpochSeconds: number): string;
  downloadWithToken(
    token: string,
    nowEpochSeconds?: number
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }>;
  deleteBlob(blobId: string): Promise<boolean>;
  getMetadata?(blobId: string): Promise<BlobClaimReference | null>;
  readVerifiedBytes?(
    blobId: string,
    options?: BlobReadOptions
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }>;
  updateScanStatus?(
    blobId: string,
    update: { readonly scanStatus: "CLEAN" | "QUARANTINED"; readonly extractedMeta?: JsonObj }
  ): Promise<BlobClaimReference>;
  lockWorm?(blobId: string): Promise<BlobClaimReference>;
}

export interface BlobClaimCheckOptions {
  readonly signingSecret: string;
  readonly maxBytes?: number;
  readonly allowedMimeTypes?: readonly string[];
}

const DEFAULT_MAX_BLOB_BYTES = 25 * 1024 * 1024; // 25 MiB

export function sanitizeDocumentFilename(raw: string): string {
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
  defaultMaxBytes: number,
  defaultAllowedMimes: ReadonlySet<string> | undefined
): void {
  const effectiveMax = input.maxBytesOverride ?? defaultMaxBytes;
  if (input.bytes.byteLength > effectiveMax) {
    throw new BlobStorageError(
      "BLOB_TOO_LARGE",
      413,
      `Binary upload size (${input.bytes.byteLength} bytes) exceeds maximum allowed ${effectiveMax} bytes`
    );
  }
  const normalizedMime = input.mimeType.trim().toLowerCase();
  const effectiveAllowed = input.allowedMimeTypesOverride
    ? new Set(input.allowedMimeTypesOverride.map((m) => m.trim().toLowerCase()))
    : defaultAllowedMimes;
  if (!normalizedMime || (effectiveAllowed && !effectiveAllowed.has(normalizedMime))) {
    throw new BlobStorageError(
      "BLOB_MIME_FORBIDDEN",
      415,
      `MIME type '${input.mimeType}' is not permitted by blob storage policy`
    );
  }
}

function enforceReadGateAndIntegrity(
  metadata: BlobClaimReference,
  bytes: Uint8Array,
  options?: BlobReadOptions
): void {
  if (metadata.scanStatus === "QUARANTINED") {
    throw new BlobStorageError(
      "BLOB_QUARANTINED",
      423,
      `Document '${metadata.blobId}' failed malware scan and is quarantined`
    );
  }
  if (metadata.scanStatus === "PENDING_SCAN" && !options?.allowPendingScan) {
    throw new BlobStorageError(
      "BLOB_SCAN_PENDING",
      409,
      `Document '${metadata.blobId}' malware scan is still pending`
    );
  }
  const actualSha = computeSha256Hex(bytes);
  if (
    actualSha !== metadata.sha256 ||
    (options?.expectedSha256 && actualSha !== options.expectedSha256)
  ) {
    throw new BlobStorageError(
      "BLOB_INTEGRITY_MISMATCH",
      500,
      `SHA-256 checksum mismatch for blob '${metadata.blobId}'`
    );
  }
}

export class InMemoryBlobClaimCheckAdapter implements BlobClaimCheckPort {
  private readonly store = new Map<
    string,
    { metadata: BlobClaimReference; readonly bytes: Uint8Array }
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
      filename: sanitizeDocumentFilename(input.filename),
      mimeType: input.mimeType.trim().toLowerCase(),
      sizeBytes: copy.byteLength,
      sha256: computeSha256Hex(copy),
      scanStatus: input.initialScanStatus ?? "CLEAN",
      uploadedBy: input.uploadedBy,
      uploadedAt: input.nowIso ?? new Date().toISOString(),
      ...(input.wormLocked ? { wormLocked: true } : {}),
      ...(input.templateId ? { templateId: input.templateId } : {})
    };
    this.store.set(blobId, { metadata, bytes: copy });
    return metadata;
  }

  async getMetadata(blobId: string): Promise<BlobClaimReference | null> {
    return this.store.get(blobId)?.metadata ?? null;
  }

  async readVerifiedBytes(
    blobId: string,
    options?: BlobReadOptions
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }> {
    const entry = this.store.get(blobId);
    if (!entry) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' not found`);
    }
    enforceReadGateAndIntegrity(entry.metadata, entry.bytes, options);
    return {
      metadata: entry.metadata,
      bytes: new Uint8Array(entry.bytes)
    };
  }

  async updateScanStatus(
    blobId: string,
    update: { readonly scanStatus: "CLEAN" | "QUARANTINED"; readonly extractedMeta?: JsonObj }
  ): Promise<BlobClaimReference> {
    const entry = this.store.get(blobId);
    if (!entry) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' not found`);
    }
    const nextMeta: BlobClaimReference = {
      ...entry.metadata,
      scanStatus: update.scanStatus,
      ...(update.extractedMeta ? { extractedMeta: structuredClone(update.extractedMeta) } : {})
    };
    entry.metadata = nextMeta;
    return nextMeta;
  }

  async lockWorm(blobId: string): Promise<BlobClaimReference> {
    const entry = this.store.get(blobId);
    if (!entry) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' not found`);
    }
    const nextMeta: BlobClaimReference = { ...entry.metadata, wormLocked: true };
    entry.metadata = nextMeta;
    return nextMeta;
  }

  createPreSignedDownloadToken(blobId: string, expiresAtEpochSeconds: number): string {
    return signTokenPayload(this.secret, blobId, expiresAtEpochSeconds);
  }

  async downloadWithToken(
    token: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }> {
    const { blobId } = verifySignedToken(this.secret, token, nowEpochSeconds);
    return this.readVerifiedBytes(blobId);
  }

  async deleteBlob(blobId: string): Promise<boolean> {
    const entry = this.store.get(blobId);
    if (!entry) return false;
    if (entry.metadata.wormLocked) {
      throw new BlobStorageError(
        "BLOB_WORM_LOCKED",
        409,
        `Blob '${blobId}' is protected by WORM legal-hold lock and cannot be deleted`
      );
    }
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
      filename: sanitizeDocumentFilename(input.filename),
      mimeType: input.mimeType.trim().toLowerCase(),
      sizeBytes: input.bytes.byteLength,
      sha256: computeSha256Hex(input.bytes),
      scanStatus: input.initialScanStatus ?? "CLEAN",
      uploadedBy: input.uploadedBy,
      uploadedAt: input.nowIso ?? new Date().toISOString(),
      ...(input.wormLocked ? { wormLocked: true } : {}),
      ...(input.templateId ? { templateId: input.templateId } : {})
    };

    const { binPath, metaPath } = this.resolveSafePaths(blobId);
    await writeFile(binPath, input.bytes);
    await writeFile(metaPath, JSON.stringify(metadata), "utf8");
    return metadata;
  }

  async getMetadata(blobId: string): Promise<BlobClaimReference | null> {
    const { metaPath } = this.resolveSafePaths(blobId);
    try {
      const raw = await readFile(metaPath, "utf8");
      return JSON.parse(raw) as BlobClaimReference;
    } catch {
      return null;
    }
  }

  async readVerifiedBytes(
    blobId: string,
    options?: BlobReadOptions
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }> {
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
    enforceReadGateAndIntegrity(metadata, bytes, options);
    return { metadata, bytes };
  }

  async updateScanStatus(
    blobId: string,
    update: { readonly scanStatus: "CLEAN" | "QUARANTINED"; readonly extractedMeta?: JsonObj }
  ): Promise<BlobClaimReference> {
    const { metaPath } = this.resolveSafePaths(blobId);
    const existing = await this.getMetadata(blobId);
    if (!existing) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' not found`);
    }
    const nextMeta: BlobClaimReference = {
      ...existing,
      scanStatus: update.scanStatus,
      ...(update.extractedMeta ? { extractedMeta: structuredClone(update.extractedMeta) } : {})
    };
    await writeFile(metaPath, JSON.stringify(nextMeta), "utf8");
    return nextMeta;
  }

  async lockWorm(blobId: string): Promise<BlobClaimReference> {
    const { metaPath } = this.resolveSafePaths(blobId);
    const existing = await this.getMetadata(blobId);
    if (!existing) {
      throw new BlobStorageError("BLOB_NOT_FOUND", 404, `Blob '${blobId}' not found`);
    }
    const nextMeta: BlobClaimReference = { ...existing, wormLocked: true };
    await writeFile(metaPath, JSON.stringify(nextMeta), "utf8");
    return nextMeta;
  }

  createPreSignedDownloadToken(blobId: string, expiresAtEpochSeconds: number): string {
    return signTokenPayload(this.secret, blobId, expiresAtEpochSeconds);
  }

  async downloadWithToken(
    token: string,
    nowEpochSeconds = Math.floor(Date.now() / 1000)
  ): Promise<{ readonly metadata: BlobClaimReference; readonly bytes: Uint8Array }> {
    const { blobId } = verifySignedToken(this.secret, token, nowEpochSeconds);
    return this.readVerifiedBytes(blobId);
  }

  async deleteBlob(blobId: string): Promise<boolean> {
    const existing = await this.getMetadata(blobId);
    if (!existing) return false;
    if (existing.wormLocked) {
      throw new BlobStorageError(
        "BLOB_WORM_LOCKED",
        409,
        `Blob '${blobId}' is protected by WORM legal-hold lock and cannot be deleted`
      );
    }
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

import { createPortloomDocumentRenderer } from "./portloom-doc-renderer.js";

// --- Outbound Declarative Document Generator & WORM Lifecycle Effect Adapter ---

export type DocumentTemplateRenderer = (
  template: CompiledDocumentTemplatePlan,
  data: JsonObj,
  metadata: EffectMetadata
) => Promise<Uint8Array | string> | Uint8Array | string;

export function interpolateDocumentTemplate(pattern: string, data: JsonObj): string {
  return pattern.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, path: string) => {
    const val = getPathValue(data, path);
    return val === undefined || val === null ? "" : String(val);
  });
}

/**
 * Generates a valid single-page PDF-1.4 binary document without external npm dependencies.
 */
export function buildMinimalPdfBytes(title: string, bodyText: string): Uint8Array {
  const esc = (s: string) =>
    s
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)")
      .replace(/[^\x20-\x7E]/g, "?");

  const lines = [title, "", ...bodyText.split(/\r?\n/)].slice(0, 42);
  const textOps = lines
    .map((line, idx) =>
      idx === 0
        ? `BT /F1 13 Tf 50 770 Td (${esc(line)}) Tj ET`
        : `BT /F1 10 Tf 50 ${765 - idx * 15} Td (${esc(line)}) Tj ET`
    )
    .join("\n");

  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n",
    "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
    `5 0 obj << /Length ${Buffer.byteLength(textOps, "utf8")} >>\nstream\n${textOps}\nendstream\nendobj\n`
  ];

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, "utf8"));
}

export class BackendDocumentEffectAdapter implements EffectOutPort {
  private readonly templatesByPortId = new Map<string, CompiledDocumentTemplatePlan>();

  constructor(
    skeleton: ApplicationSkeleton,
    private readonly blobStore: BlobClaimCheckPort,
    private readonly options?: {
      readonly renderer?: DocumentTemplateRenderer;
    }
  ) {
    for (const tpl of Object.values(skeleton.adapterPlans.documentTemplates ?? {})) {
      this.templatesByPortId.set(tpl.portId, tpl);
    }
  }

  canHandle(portId: string): boolean {
    return portId === "blob.wormLock" || this.templatesByPortId.has(portId);
  }

  async emit(portId: string, payload: JsonObj, metadata: EffectMetadata): Promise<unknown> {
    if (portId === "blob.wormLock") {
      const ids = Array.isArray(payload["blobIds"]) ? payload["blobIds"].map(String) : [];
      let lockedCount = 0;
      if (this.blobStore.lockWorm) {
        for (const bId of ids) {
          if (bId) {
            await this.blobStore.lockWorm(bId);
            lockedCount += 1;
          }
        }
      }
      return { lockedCount };
    }

    const tpl = this.templatesByPortId.get(portId);
    if (!tpl) {
      throw new Error(`Unknown document template port '${portId}'`);
    }

    const scopeData: JsonObj = {
      ...payload,
      id: payload["id"] ?? metadata.aggregateId
    };
    const filename = sanitizeDocumentFilename(
      interpolateDocumentTemplate(tpl.filenamePattern, scopeData)
    );

    let bytes: Uint8Array;
    const effectiveRenderer =
      this.options?.renderer ??
      (tpl.docDefinition || tpl.workbookPatch || tpl.contentFrom || tpl.utf8Bom
        ? createPortloomDocumentRenderer()
        : undefined);
    if (effectiveRenderer) {
      const out = await effectiveRenderer(tpl, scopeData, metadata);
      bytes = typeof out === "string" ? new Uint8Array(Buffer.from(out, "utf8")) : out;
    } else {
      const bodyText = tpl.templateBody
        ? interpolateDocumentTemplate(tpl.templateBody, scopeData)
        : Object.entries(scopeData)
            .filter(([, v]) => typeof v !== "object")
            .map(([k, v]) => `${k}: ${String(v)}`)
            .join("\n");

      bytes =
        tpl.mimeType.toLowerCase() === "application/pdf"
          ? buildMinimalPdfBytes(`${tpl.templateId} (${metadata.aggregateId})`, bodyText)
          : new Uint8Array(Buffer.from(bodyText, "utf8"));
    }

    return this.blobStore.stageUpload({
      filename,
      mimeType: tpl.mimeType,
      bytes,
      uploadedBy: `system:docgen:${tpl.templateId}`,
      nowIso: metadata.timestamp,
      initialScanStatus: "CLEAN",
      wormLocked: tpl.wormLock,
      templateId: tpl.templateId
    });
  }
}
