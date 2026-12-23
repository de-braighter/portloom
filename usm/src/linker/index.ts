import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { ApplicationSkeleton, JsonObj } from "../kernel/skeleton-types.js";
import { compileFromMemory } from "./browser-compiler.js";
import { SkeletonCompileError } from "./errors.js";
import { verifyI18nCatalogDocument, type VerifiedI18nCatalogBundle } from "./i18n-validator.js";
import { compileAndVerifyRuleLibrary, type ValidatedRuleLibrary } from "./rule-library.js";

export * from "./browser-compiler.js";

export interface VerifiedSeedManifestEntry {
  readonly id: string;
  readonly file: string;
  readonly sha256: string;
  readonly metadata?: JsonObj;
  readonly document: JsonObj;
}

export interface VerifiedSeedManifestBundle {
  readonly manifest: string;
  readonly version: string;
  readonly entries: readonly VerifiedSeedManifestEntry[];
}

function canonicalJsonForChecksum(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonForChecksum(v)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const sortedKeys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${sortedKeys
      .map((k) => `${JSON.stringify(k)}:${canonicalJsonForChecksum(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function computeCanonicalDocumentSha256(value: unknown): string {
  return createHash("sha256")
    .update(canonicalJsonForChecksum(value), "utf8")
    .digest("hex");
}

function isPlainSeedFileName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..");
}

export function verifySeedManifestFile(manifestPath: string): VerifiedSeedManifestBundle {
  const absPath = resolve(manifestPath);
  const dir = dirname(absPath);
  const manifestFileName = basename(absPath);
  const raw = parseYaml(readFileSync(absPath, "utf8")) as JsonObj;

  const manifestName = typeof raw["manifest"] === "string" ? raw["manifest"].trim() : "";
  const version = typeof raw["version"] === "string" ? raw["version"].trim() : "";
  if (raw["usmVersion"] !== "1.0" || raw["kind"] !== "SeedManifest" || !manifestName || !version) {
    throw new SkeletonCompileError(
      "INVALID_MODULE_HEADER",
      `Invalid SeedManifest header in '${manifestPath}' (expected usmVersion='1.0', kind='SeedManifest', non-empty 'manifest' and 'version')`,
      manifestPath
    );
  }
  if (!Array.isArray(raw["entries"]) || raw["entries"].length === 0) {
    throw new SkeletonCompileError(
      "PORT_CONTRACT_MISMATCH",
      `SeedManifest '${manifestName}' must declare a non-empty 'entries' array`,
      `${manifestPath}#entries`
    );
  }

  const fileSuffix =
    typeof raw["fileSuffix"] === "string" && raw["fileSuffix"].trim().length > 0
      ? raw["fileSuffix"].trim()
      : undefined;
  const rawEntries = raw["entries"] as readonly JsonObj[];
  const listedFiles = new Set<string>();

  for (let i = 0; i < rawEntries.length; i++) {
    const file = typeof rawEntries[i]?.["file"] === "string" ? String(rawEntries[i]!["file"]) : "";
    if (!isPlainSeedFileName(file) || file === manifestFileName) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `SeedManifest '${manifestName}' entry #${i + 1} has invalid file name '${file}' (plain directory-local file names only)`,
        `${manifestPath}#entries[${i}].file`
      );
    }
    listedFiles.add(file);
  }

  if (fileSuffix) {
    const actualFiles = readdirSync(dir).filter(
      (f) => f !== manifestFileName && f.endsWith(fileSuffix)
    );
    for (const f of actualFiles) {
      if (!listedFiles.has(f)) {
        throw new SkeletonCompileError(
          "PORT_CONTRACT_MISMATCH",
          `SeedManifest '${manifestName}' integrity check failed: '${f}' is present in '${dir}' but not listed in '${manifestFileName}'`,
          `${manifestPath}#entries`
        );
      }
    }
  }

  const verifiedEntries: VerifiedSeedManifestEntry[] = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i]!;
    const id = typeof entry["id"] === "string" ? entry["id"].trim() : "";
    const file = String(entry["file"]);
    const expectedSha =
      typeof entry["sha256"] === "string" ? entry["sha256"].trim().toLowerCase() : "";
    if (!id || !/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `SeedManifest '${manifestName}' entry '${file}' requires non-empty 'id' and 64-char hex 'sha256'`,
        `${manifestPath}#entries[${i}]`
      );
    }
    const targetFilePath = resolve(dir, file);
    if (!existsSync(targetFilePath)) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `SeedManifest '${manifestName}' integrity check failed: listed file '${file}' is missing`,
        `${manifestPath}#entries[${i}].file`
      );
    }
    const parsedDoc = parseYaml(readFileSync(targetFilePath, "utf8")) as JsonObj;
    if (
      parsedDoc &&
      typeof parsedDoc === "object" &&
      typeof parsedDoc["id"] === "string" &&
      parsedDoc["id"] !== id
    ) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `SeedManifest '${manifestName}' entry id '${id}' does not match document id '${parsedDoc["id"]}' in '${file}'`,
        `${manifestPath}#entries[${i}].id`
      );
    }
    const actualSha = computeCanonicalDocumentSha256(parsedDoc);
    if (actualSha !== expectedSha) {
      throw new SkeletonCompileError(
        "PORT_CONTRACT_MISMATCH",
        `SeedManifest '${manifestName}' SHA-256 mismatch for '${file}': expected ${expectedSha}, computed ${actualSha}`,
        `${manifestPath}#entries[${i}].sha256`
      );
    }
    verifiedEntries.push({
      id,
      file,
      sha256: actualSha,
      ...(entry["metadata"] && typeof entry["metadata"] === "object"
        ? { metadata: entry["metadata"] as JsonObj }
        : {}),
      document: parsedDoc
    });
  }

  return {
    manifest: manifestName,
    version,
    entries: verifiedEntries
  };
}

export function verifyI18nCatalogFile(i18nYamlPath: string): VerifiedI18nCatalogBundle {
  const absPath = resolve(i18nYamlPath);
  const baseDir = dirname(absPath);
  const raw = parseYaml(readFileSync(absPath, "utf8")) as JsonObj;
  const moduleRelPaths = Array.isArray(raw["modules"])
    ? (raw["modules"] as readonly unknown[]).map((m) => String(m ?? "").trim()).filter(Boolean)
    : [];
  const compiledSkeletons = moduleRelPaths.map((relMod) => compileFromFile(resolve(baseDir, relMod)));
  return verifyI18nCatalogDocument(raw, compiledSkeletons, absPath);
}

export function compileFromFile(moduleYamlPath: string): ApplicationSkeleton {
  const absModPath = resolve(moduleYamlPath);
  const baseDir = dirname(absModPath);
  const modText = readFileSync(absModPath, "utf8");
  const moduleDoc = parseYaml(modText) as JsonObj;

  const contracts: Record<string, JsonObj> = {};
  const rawContracts = (moduleDoc["contracts"] as JsonObj | undefined) ?? {};
  for (const [alias, cVal] of Object.entries(rawContracts)) {
    const relPath = String((cVal as JsonObj)["openapi"]);
    const oaText = readFileSync(resolve(baseDir, relPath), "utf8");
    contracts[alias] = parseYaml(oaText) as JsonObj;
  }

  const ruleLibraries: Record<string, JsonObj> = {};
  const rawLibs = (moduleDoc["ruleLibraries"] as JsonObj | undefined) ?? {};
  for (const [alias, lVal] of Object.entries(rawLibs)) {
    const relPath = String((lVal as JsonObj)["source"]);
    const libText = readFileSync(resolve(baseDir, relPath), "utf8");
    ruleLibraries[alias] = parseYaml(libText) as JsonObj;
  }

  // Fold external documentTemplates files (docFile, themeFile, workbookPatch.templateFile) into memory
  const rawOutbound = moduleDoc["outbound"] as JsonObj | undefined;
  const rawDocTpls = rawOutbound?.["documentTemplates"] as JsonObj | undefined;
  if (rawDocTpls && typeof rawDocTpls === "object") {
    const hydratedDocTpls: Record<string, JsonObj> = {};
    for (const [tplId, tplVal] of Object.entries(rawDocTpls)) {
      const tplObj = { ...((tplVal as JsonObj | undefined) ?? {}) };
      let assetDir = baseDir;
      if (typeof tplObj["docFile"] === "string" && !tplObj["doc"]) {
        const absDoc = resolve(baseDir, tplObj["docFile"]);
        assetDir = dirname(absDoc);
        tplObj["doc"] = parseYaml(readFileSync(absDoc, "utf8")) as JsonObj;
        delete tplObj["docFile"];
      }
      if (typeof tplObj["themeFile"] === "string" && !tplObj["theme"]) {
        const absTheme = resolve(baseDir, tplObj["themeFile"]);
        tplObj["theme"] = parseYaml(readFileSync(absTheme, "utf8")) as JsonObj;
        delete tplObj["themeFile"];
      }
      if (!tplObj["assetBaseDir"]) {
        tplObj["assetBaseDir"] = assetDir;
      }
      if (tplObj["workbookPatch"] && typeof tplObj["workbookPatch"] === "object") {
        const wpObj = { ...(tplObj["workbookPatch"] as JsonObj) };
        if (typeof wpObj["templateFile"] === "string" && !wpObj["templateBase64"]) {
          const absWb = resolve(baseDir, wpObj["templateFile"]);
          wpObj["templateBase64"] = readFileSync(absWb).toString("base64");
          delete wpObj["templateFile"];
        }
        tplObj["workbookPatch"] = wpObj;
      }
      hydratedDocTpls[tplId] = tplObj;
    }
    moduleDoc["outbound"] = {
      ...rawOutbound,
      documentTemplates: hydratedDocTpls
    };
  }

  return compileFromMemory({ moduleDoc, contracts, ruleLibraries });
}

export function verifyRuleLibraryFile(ruleYamlPath: string): ValidatedRuleLibrary {
  const absPath = resolve(ruleYamlPath);
  const doc = parseYaml(readFileSync(absPath, "utf8")) as JsonObj;
  return compileAndVerifyRuleLibrary(doc, absPath);
}
