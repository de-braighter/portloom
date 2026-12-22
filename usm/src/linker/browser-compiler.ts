import type { ApplicationSkeleton, JsonObj } from "../kernel/skeleton-types.js";
import { compileBackendModule } from "./backend-compiler.js";
import { SkeletonCompileError } from "./errors.js";
import { compileFrontendModule } from "./frontend-compiler.js";
import { compileAndVerifyRuleLibrary, type ValidatedRuleLibrary } from "./rule-library.js";
import { parseOpenApiContract, type ParsedOpenApiContract } from "./schema-folder.js";

export * from "./errors.js";
export * from "./expr-dsl.js";
export * from "./structural-validator.js";
export * from "./decision-table-compiler.js";
export * from "./rule-library.js";
export * from "./schema-folder.js";
export * from "./rule-inliner.js";
export * from "./backend-compiler.js";
export * from "./frontend-compiler.js";
export * from "./diagram-generator.js";
export * from "./i18n-validator.js";

export interface InMemoryBundleInput {
  readonly moduleDoc: JsonObj;
  readonly contracts?: Readonly<Record<string, JsonObj>>;
  readonly ruleLibraries?: Readonly<Record<string, JsonObj>>;
}

// Pure deterministic 128-bit FNV-1a hex fingerprint (zero node:crypto dependency, works identically in Browser & Node)
export function computeDeterministicSourceHash(payload: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  let h3 = 0x9e3779b9;
  let h4 = 0x85ebca6b;
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c << 3) | (c >>> 5)), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (c + i), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (c ^ 0x5a), 0x27d4eb2f) >>> 0;
  }
  return [h1, h2, h3, h4].map((n) => n.toString(16).padStart(8, "0")).join("");
}

export function compileFromMemory(bundle: InMemoryBundleInput): ApplicationSkeleton {
  const rawMod = bundle.moduleDoc;
  const hash = computeDeterministicSourceHash(JSON.stringify(bundle));

  const libraries: Record<string, ValidatedRuleLibrary> = {};
  const rawLibImports = (rawMod["ruleLibraries"] as JsonObj | undefined) ?? {};
  for (const [alias, impVal] of Object.entries(rawLibImports)) {
    const imp = impVal as JsonObj;
    const srcKey = String(imp["source"] ?? alias);
    const libDoc = bundle.ruleLibraries?.[alias] ?? bundle.ruleLibraries?.[srcKey];
    if (!libDoc) {
      throw new SkeletonCompileError(
        "UNKNOWN_RULE_REFERENCE",
        `RuleLibrary '${alias}' ('${srcKey}') not provided in bundle`,
        `ruleLibraries.${alias}`
      );
    }
    libraries[alias] = compileAndVerifyRuleLibrary(libDoc, srcKey);
  }

  const contracts: Record<string, ParsedOpenApiContract> = {};
  const rawContracts = (rawMod["contracts"] as JsonObj | undefined) ?? {};
  for (const [alias, cVal] of Object.entries(rawContracts)) {
    const c = cVal as JsonObj;
    const openapiPath = String(c["openapi"] ?? alias);
    const oaDoc = bundle.contracts?.[alias] ?? bundle.contracts?.[openapiPath];
    if (!oaDoc) {
      throw new SkeletonCompileError(
        "UNKNOWN_CONTRACT_OR_OPERATION",
        `OpenAPI contract '${alias}' ('${openapiPath}') not provided in bundle`,
        `contracts.${alias}`
      );
    }
    contracts[alias] = parseOpenApiContract(
      alias,
      oaDoc,
      typeof c["affordanceField"] === "string" ? c["affordanceField"] : "_actions",
      typeof c["versionField"] === "string" ? c["versionField"] : "_version"
    );
  }

  if (rawMod["kind"] === "BackendModule") {
    return compileBackendModule(rawMod, contracts, libraries, hash);
  }
  if (rawMod["kind"] === "FrontendModule") {
    return compileFrontendModule(rawMod, contracts, libraries, hash);
  }
  throw new SkeletonCompileError(
    "INVALID_MODULE_HEADER",
    `Expected kind 'BackendModule' or 'FrontendModule', got '${String(rawMod["kind"])}'`
  );
}
