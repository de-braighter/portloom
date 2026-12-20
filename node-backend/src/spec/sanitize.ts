import type { SpecDocument } from "./model.js";

export const EXTENSION_KEY = "x-portloom";

/**
 * Recursively strips every "x-portloom" key so internal bindings, hooks,
 * and persistence details never leak from GET /openapi.json.
 */
export function sanitizeDocument(doc: SpecDocument): Record<string, unknown> {
  const stripped = stripExtensionKeys(doc.raw);
  return stripped && typeof stripped === "object" && !Array.isArray(stripped)
    ? (stripped as Record<string, unknown>)
    : {};
}

export function sanitizedDocumentJson(doc: SpecDocument): string {
  return JSON.stringify(sanitizeDocument(doc), null, 2);
}

function stripExtensionKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripExtensionKeys);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === EXTENSION_KEY) {
        continue;
      }
      out[key] = stripExtensionKeys(entry);
    }
    return out;
  }
  return value;
}
