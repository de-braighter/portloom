import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import type { PrincipalContext, RuntimeContextPort } from "../../kernel/ports.js";

export function generateUuidV7(timestampMs = Date.now()): string {
  const bytes = randomBytes(16);
  const ts = BigInt(timestampMs);
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 9562 variant
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class NodeBackendContextAdapter implements RuntimeContextPort {
  private readonly als = new AsyncLocalStorage<PrincipalContext>();
  private readonly fallbackPrincipal: PrincipalContext;

  constructor(fallbackPrincipal?: PrincipalContext) {
    this.fallbackPrincipal = fallbackPrincipal ?? {
      subject: "anonymous",
      roles: [],
      claims: {}
    };
  }

  runWithPrincipal<T>(principal: PrincipalContext, fn: () => Promise<T>): Promise<T> {
    return this.als.run(principal, fn);
  }

  now(): string {
    return new Date().toISOString();
  }

  newId(strategy: "uuidv7" | "uuidv4" | "assigned", providedId?: string): string {
    if (strategy === "assigned" && providedId) return providedId;
    if (strategy === "uuidv4") return randomUUID();
    return generateUuidV7();
  }

  principal(): PrincipalContext {
    return this.als.getStore() ?? this.fallbackPrincipal;
  }
}
