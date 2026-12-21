import type {
  CompiledDeltaPlan,
  CompiledFieldDescriptor,
  CompiledFieldSemantics,
  FieldType,
  HttpCallPlan,
  JsonObj
} from "../kernel/skeleton-types.js";
import { SkeletonCompileError } from "./errors.js";

export interface ParsedOpenApiOperation {
  readonly contractAlias: string;
  readonly operationId: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly pathTemplate: string;
  readonly pathParams: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly queryParams: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly headerParams?: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly requestSchema?: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly responseSchema?: Readonly<Record<string, CompiledFieldDescriptor>>;
  readonly successStatus: number;
  readonly isWebhook?: boolean;
}

export interface ParsedOpenApiContract {
  readonly alias: string;
  readonly affordanceField: string;
  readonly versionField: string;
  readonly rawDoc: JsonObj;
  readonly schemas: Readonly<Record<string, Readonly<Record<string, CompiledFieldDescriptor>>>>;
  readonly operations: Readonly<Record<string, ParsedOpenApiOperation>>;
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

export function parseOpenApiContract(
  alias: string,
  rawDoc: JsonObj,
  affordanceField = "_actions",
  versionField = "_version"
): ParsedOpenApiContract {
  const components = (rawDoc["components"] as JsonObj | undefined) ?? {};
  const rawSchemas = (components["schemas"] as JsonObj | undefined) ?? {};

  const schemas: Record<string, Readonly<Record<string, CompiledFieldDescriptor>>> = {};
  for (const schemaName of Object.keys(rawSchemas)) {
    const resolved = resolveOpenApiSchemaNode(rawDoc, { $ref: `#/components/schemas/${schemaName}` });
    if (resolved.properties) {
      schemas[schemaName] = resolved.properties;
    }
  }

  const operations: Record<string, ParsedOpenApiOperation> = {};
  const paths = (rawDoc["paths"] as JsonObj | undefined) ?? {};
  const webhooks = (rawDoc["webhooks"] as JsonObj | undefined) ?? {};

  const collectOperationsFromMap = (mapObj: JsonObj, isWebhook: boolean): void => {
    for (const [keyName, itemRaw] of Object.entries(mapObj)) {
      const pathTemplate = isWebhook ? `webhook:${keyName}` : keyName;
      const pathItem = itemRaw as JsonObj;
      const sharedParams = (pathItem["parameters"] as readonly JsonObj[] | undefined) ?? [];

      for (const methodLower of HTTP_METHODS) {
        const opRaw = pathItem[methodLower] as JsonObj | undefined;
        if (!opRaw) continue;
        const operationId =
          typeof opRaw["operationId"] === "string"
            ? opRaw["operationId"]
            : isWebhook
              ? keyName
              : undefined;
        if (!operationId) continue;

        const allParams = [...sharedParams, ...((opRaw["parameters"] as readonly JsonObj[] | undefined) ?? [])];
        const pathParams: Record<string, CompiledFieldDescriptor> = {};
        const queryParams: Record<string, CompiledFieldDescriptor> = {};
        const headerParams: Record<string, CompiledFieldDescriptor> = {};

        for (const param of allParams) {
          const pName = String(param["name"] ?? "");
          const pIn = String(param["in"] ?? "query");
          const pRequired = Boolean(param["required"]);
          const pSchemaRaw = (param["schema"] as JsonObj | undefined) ?? { type: "string" };
          const desc = buildFieldFromSchemaNode(rawDoc, pName, pSchemaRaw, pRequired);
          if (pIn === "path") pathParams[pName] = desc;
          else if (pIn === "query") queryParams[pName] = desc;
          else if (pIn === "header") headerParams[pName] = desc;
        }

        let requestSchema: Readonly<Record<string, CompiledFieldDescriptor>> | undefined;
        const reqBody = opRaw["requestBody"] as JsonObj | undefined;
        const reqJsonSchema = ((reqBody?.["content"] as JsonObj | undefined)?.["application/json"] as JsonObj | undefined)?.[
          "schema"
        ] as JsonObj | undefined;
        if (reqJsonSchema) {
          requestSchema = resolveOpenApiSchemaNode(rawDoc, reqJsonSchema).properties;
        }

        let responseSchema: Readonly<Record<string, CompiledFieldDescriptor>> | undefined;
        let successStatus = methodLower === "post" ? 201 : 200;
        const responses = (opRaw["responses"] as JsonObj | undefined) ?? {};
        for (const code of ["200", "201", "202", "204"]) {
          if (Object.hasOwn(responses, code)) {
            successStatus = Number(code);
            const respObj = responses[code] as JsonObj;
            const respJsonSchema = ((respObj["content"] as JsonObj | undefined)?.["application/json"] as JsonObj | undefined)?.[
              "schema"
            ] as JsonObj | undefined;
            if (respJsonSchema) {
              responseSchema = resolveOpenApiSchemaNode(rawDoc, respJsonSchema).properties;
            }
            break;
          }
        }

        operations[operationId] = {
          contractAlias: alias,
          operationId,
          method: methodLower.toUpperCase() as ParsedOpenApiOperation["method"],
          pathTemplate,
          pathParams,
          queryParams,
          headerParams,
          requestSchema,
          responseSchema,
          successStatus,
          ...(isWebhook ? { isWebhook: true } : {})
        };
      }
    }
  };

  collectOperationsFromMap(paths, false);
  collectOperationsFromMap(webhooks, true);

  return {
    alias,
    affordanceField,
    versionField,
    rawDoc,
    schemas,
    operations
  };
}

export function toHttpCallPlan(contract: ParsedOpenApiContract, op: ParsedOpenApiOperation): HttpCallPlan {
  return {
    portKey: `${contract.alias}.${op.operationId}`,
    contractAlias: contract.alias,
    operationId: op.operationId,
    method: op.method,
    pathTemplate: op.pathTemplate,
    pathParams: Object.keys(op.pathParams),
    queryParams: Object.keys(op.queryParams),
    hasRequestBody: op.requestSchema !== undefined,
    versionField: contract.versionField,
    affordanceField: contract.affordanceField
  };
}

function derefJsonPointer(doc: JsonObj, ref: string): JsonObj {
  if (!ref.startsWith("#/")) {
    throw new SkeletonCompileError("UNKNOWN_CONTRACT_OR_OPERATION", `Unsupported external $ref '${ref}'`);
  }
  const segments = ref.slice(2).split("/");
  let cursor: unknown = doc;
  for (const seg of segments) {
    if (!cursor || typeof cursor !== "object") {
      throw new SkeletonCompileError("UNKNOWN_CONTRACT_OR_OPERATION", `Cannot resolve $ref '${ref}'`);
    }
    cursor = (cursor as JsonObj)[seg];
  }
  if (!cursor || typeof cursor !== "object") {
    throw new SkeletonCompileError("UNKNOWN_CONTRACT_OR_OPERATION", `Target of $ref '${ref}' not found`);
  }
  return cursor as JsonObj;
}

function resolveOpenApiSchemaNode(doc: JsonObj, rawSchema: JsonObj): CompiledFieldDescriptor {
  return buildFieldFromSchemaNode(doc, "__root__", rawSchema, false);
}

export function buildFieldFromSchemaNode(
  doc: JsonObj,
  name: string,
  rawInput: JsonObj,
  required: boolean
): CompiledFieldDescriptor {
  let schema: JsonObj = rawInput;
  const seenRefs = new Set<string>();
  while (typeof schema["$ref"] === "string") {
    const refTarget = schema["$ref"];
    if (seenRefs.has(refTarget)) {
      throw new SkeletonCompileError(
        "UNKNOWN_CONTRACT_OR_OPERATION",
        `Cyclic $ref '${refTarget}' detected in OpenAPI schema`
      );
    }
    seenRefs.add(refTarget);
    const derefed = derefJsonPointer(doc, refTarget);
    const { $ref: _dropped, ...overrides } = schema;
    void _dropped;
    schema = { ...derefed, ...overrides };
  }

  const enumVals = Array.isArray(schema["enum"])
    ? (schema["enum"] as readonly (string | number)[])
    : undefined;
  const inferredType: FieldType =
    (schema["type"] as FieldType | undefined) ??
    (schema["properties"] ? "object" : schema["items"] ? "array" : "string");

  let properties: Record<string, CompiledFieldDescriptor> | undefined;
  if (schema["properties"] && typeof schema["properties"] === "object") {
    const reqSet = new Set(
      Array.isArray(schema["required"]) ? (schema["required"] as readonly string[]) : []
    );
    properties = {};
    for (const [propName, propRaw] of Object.entries(schema["properties"] as JsonObj)) {
      properties[propName] = buildFieldFromSchemaNode(
        doc,
        propName,
        propRaw as JsonObj,
        reqSet.has(propName)
      );
    }
  }

  let additionalProperties: CompiledFieldDescriptor | undefined;
  if (schema["additionalProperties"] && typeof schema["additionalProperties"] === "object") {
    additionalProperties = buildFieldFromSchemaNode(
      doc,
      `${name}[*]`,
      schema["additionalProperties"] as JsonObj,
      false
    );
  }

  let items: CompiledFieldDescriptor | undefined;
  if (schema["items"] && typeof schema["items"] === "object") {
    items = buildFieldFromSchemaNode(doc, `${name}[]`, schema["items"] as JsonObj, false);
  }

  return {
    name,
    type: inferredType,
    format: typeof schema["format"] === "string" ? schema["format"] : undefined,
    required,
    readOnly: Boolean(schema["readOnly"]),
    writeOnly: Boolean(schema["writeOnly"]),
    enumValues: enumVals,
    minimum: typeof schema["minimum"] === "number" ? schema["minimum"] : undefined,
    maximum: typeof schema["maximum"] === "number" ? schema["maximum"] : undefined,
    minLength: typeof schema["minLength"] === "number" ? schema["minLength"] : undefined,
    maxLength: typeof schema["maxLength"] === "number" ? schema["maxLength"] : undefined,
    pattern: typeof schema["pattern"] === "string" ? schema["pattern"] : undefined,
    defaultValue: schema["default"],
    properties,
    ...(additionalProperties ? { additionalProperties } : {}),
    items
  };
}

export function foldModelFields(
  modelLocation: string,
  baseFieldsInput: Readonly<Record<string, CompiledFieldDescriptor>>,
  rawDelta: JsonObj | undefined,
  contracts: Readonly<Record<string, ParsedOpenApiContract>>
): Record<string, CompiledFieldDescriptor> {
  let fields: Record<string, CompiledFieldDescriptor> = { ...baseFieldsInput };
  if (!rawDelta) return fields;

  if (Array.isArray(rawDelta["include"])) {
    const allowed = new Set(rawDelta["include"] as readonly string[]);
    fields = Object.fromEntries(Object.entries(fields).filter(([k]) => allowed.has(k)));
  }

  if (Array.isArray(rawDelta["exclude"])) {
    const blocked = new Set(rawDelta["exclude"] as readonly string[]);
    fields = Object.fromEntries(Object.entries(fields).filter(([k]) => !blocked.has(k)));
  }

  if (rawDelta["extend"] && typeof rawDelta["extend"] === "object") {
    for (const [extName, extRaw] of Object.entries(rawDelta["extend"] as JsonObj)) {
      const extObj = extRaw as JsonObj;
      fields[extName] = buildFieldFromSchemaNode({}, extName, extObj, Boolean(extObj["required"]));
    }
  }

  if (rawDelta["narrow"] && typeof rawDelta["narrow"] === "object") {
    for (const [fieldName, narrowRaw] of Object.entries(rawDelta["narrow"] as JsonObj)) {
      const base = fields[fieldName];
      if (!base) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `Cannot narrow non-existent field '${fieldName}'`,
          modelLocation
        );
      }
      const n = narrowRaw as JsonObj;
      enforceMonotonicNarrowing(base, n, `${modelLocation}.delta.narrow.${fieldName}`);
      fields[fieldName] = {
        ...base,
        required: n["required"] === true ? true : base.required,
        minLength: typeof n["minLength"] === "number" ? n["minLength"] : base.minLength,
        maxLength: typeof n["maxLength"] === "number" ? n["maxLength"] : base.maxLength,
        minimum: typeof n["minimum"] === "number" ? n["minimum"] : base.minimum,
        maximum: typeof n["maximum"] === "number" ? n["maximum"] : base.maximum,
        pattern: typeof n["pattern"] === "string" ? n["pattern"] : base.pattern,
        enumValues: Array.isArray(n["enum"]) ? (n["enum"] as readonly (string | number)[]) : base.enumValues
      };
    }
  }

  if (rawDelta["semantics"] && typeof rawDelta["semantics"] === "object") {
    for (const [fieldPath, semRaw] of Object.entries(rawDelta["semantics"] as JsonObj)) {
      const semObj = semRaw as JsonObj;
      let dependsOn: Record<string, string> | undefined;
      if (semObj["dependsOn"] && typeof semObj["dependsOn"] === "object" && !Array.isArray(semObj["dependsOn"])) {
        dependsOn = {};
        for (const [qParam, localSrcVal] of Object.entries(semObj["dependsOn"] as JsonObj)) {
          const localSrc = String(localSrcVal);
          if (!Object.hasOwn(fields, localSrc)) {
            throw new SkeletonCompileError(
              "UNKNOWN_VAR_PATH",
              `semantics.${fieldPath}.dependsOn.${qParam} references unknown sibling field '${localSrc}'`,
              `${modelLocation}.semantics.${fieldPath}.dependsOn`
            );
          }
          dependsOn[qParam] = localSrc;
        }
      }
      const sem: CompiledFieldSemantics = {
        kind: String(semObj["kind"] ?? "text"),
        currencyField: typeof semObj["currencyField"] === "string" ? semObj["currencyField"] : undefined,
        searchPort: typeof semObj["searchPort"] === "string" ? semObj["searchPort"] : undefined,
        displayField: typeof semObj["displayField"] === "string" ? semObj["displayField"] : undefined,
        valueField: typeof semObj["valueField"] === "string" ? semObj["valueField"] : undefined,
        ...(typeof semObj["searchParam"] === "string" ? { searchParam: semObj["searchParam"] } : {}),
        ...(typeof semObj["minChars"] === "number" ? { minChars: semObj["minChars"] } : {}),
        ...(typeof semObj["limit"] === "number" ? { limit: semObj["limit"] } : {}),
        ...(dependsOn && Object.keys(dependsOn).length > 0 ? { dependsOn } : {}),
        ...(typeof semObj["uploadPort"] === "string" ? { uploadPort: semObj["uploadPort"] } : {}),
        ...(typeof semObj["downloadPort"] === "string" ? { downloadPort: semObj["downloadPort"] } : {}),
        ...(Array.isArray(semObj["allowedMimeTypes"])
          ? { allowedMimeTypes: (semObj["allowedMimeTypes"] as readonly unknown[]).map(String) }
          : {}),
        ...(typeof semObj["maxBytes"] === "number" ? { maxBytes: semObj["maxBytes"] } : {})
      };
      if (sem.searchPort) {
        resolveContractOperation(contracts, sem.searchPort, `${modelLocation}.semantics.${fieldPath}`);
      }
      if (sem.uploadPort) {
        resolveContractOperation(contracts, sem.uploadPort, `${modelLocation}.semantics.${fieldPath}.uploadPort`);
      }
      if (sem.downloadPort) {
        resolveContractOperation(contracts, sem.downloadPort, `${modelLocation}.semantics.${fieldPath}.downloadPort`);
      }

      const attachNestedSemantics = (
        map: Readonly<Record<string, CompiledFieldDescriptor>>,
        parts: readonly string[]
      ): Record<string, CompiledFieldDescriptor> | null => {
        const head = parts[0]!;
        const target = map[head];
        if (!target) return null;
        if (parts.length === 1) {
          return { ...map, [head]: { ...target, semantics: sem } };
        }
        if (!target.properties) return null;
        const updatedChildren = attachNestedSemantics(target.properties, parts.slice(1));
        if (!updatedChildren) return null;
        return { ...map, [head]: { ...target, properties: updatedChildren } };
      };

      const updated = attachNestedSemantics(fields, fieldPath.split("."));
      if (!updated) {
        throw new SkeletonCompileError(
          "UNKNOWN_VAR_PATH",
          `Cannot attach semantics to non-existent field '${fieldPath}'`,
          modelLocation
        );
      }
      Object.assign(fields, updated);
    }
  }

  return fields;
}

function enforceMonotonicNarrowing(base: CompiledFieldDescriptor, narrow: JsonObj, location: string): void {
  if (narrow["required"] === false && base.required) {
    throw new SkeletonCompileError("NON_MONOTONIC_CONSTRAINT", "Cannot relax required=true to false", location);
  }
  if (
    typeof narrow["minLength"] === "number" &&
    base.minLength !== undefined &&
    narrow["minLength"] < base.minLength
  ) {
    throw new SkeletonCompileError(
      "NON_MONOTONIC_CONSTRAINT",
      `minLength ${narrow["minLength"]} is weaker than contract minLength ${base.minLength}`,
      location
    );
  }
  if (
    typeof narrow["maxLength"] === "number" &&
    base.maxLength !== undefined &&
    narrow["maxLength"] > base.maxLength
  ) {
    throw new SkeletonCompileError(
      "NON_MONOTONIC_CONSTRAINT",
      `maxLength ${narrow["maxLength"]} exceeds contract maxLength ${base.maxLength}`,
      location
    );
  }
  if (
    typeof narrow["minimum"] === "number" &&
    base.minimum !== undefined &&
    narrow["minimum"] < base.minimum
  ) {
    throw new SkeletonCompileError(
      "NON_MONOTONIC_CONSTRAINT",
      `minimum ${narrow["minimum"]} is weaker than contract minimum ${base.minimum}`,
      location
    );
  }
  if (
    typeof narrow["maximum"] === "number" &&
    base.maximum !== undefined &&
    narrow["maximum"] > base.maximum
  ) {
    throw new SkeletonCompileError(
      "NON_MONOTONIC_CONSTRAINT",
      `maximum ${narrow["maximum"]} exceeds contract maximum ${base.maximum}`,
      location
    );
  }
  if (Array.isArray(narrow["enum"]) && base.enumValues) {
    for (const val of narrow["enum"] as readonly (string | number)[]) {
      if (!base.enumValues.includes(val)) {
        throw new SkeletonCompileError(
          "NON_MONOTONIC_CONSTRAINT",
          `Enum value '${String(val)}' is not permitted by contract enum [${base.enumValues.join(", ")}]`,
          location
        );
      }
    }
  }
}

export function resolveSchemaRefFields(
  refStr: string,
  contracts: Readonly<Record<string, ParsedOpenApiContract>>,
  location: string
): Readonly<Record<string, CompiledFieldDescriptor>> {
  const hashIdx = refStr.indexOf("#/components/schemas/");
  if (hashIdx <= 0) {
    throw new SkeletonCompileError(
      "UNKNOWN_CONTRACT_OR_OPERATION",
      `Expected '<contractAlias>#/components/schemas/<SchemaName>', got '${refStr}'`,
      location
    );
  }
  const alias = refStr.slice(0, hashIdx);
  const schemaName = refStr.slice(hashIdx + "#/components/schemas/".length);
  const contract = contracts[alias];
  if (!contract) {
    throw new SkeletonCompileError("UNKNOWN_CONTRACT_OR_OPERATION", `Unknown contract alias '${alias}'`, location);
  }
  const schemaFields = contract.schemas[schemaName];
  if (!schemaFields) {
    throw new SkeletonCompileError(
      "UNKNOWN_CONTRACT_OR_OPERATION",
      `Schema '${schemaName}' not found in contract '${alias}'`,
      location
    );
  }
  return schemaFields;
}

export function resolveContractOperation(
  contracts: Readonly<Record<string, ParsedOpenApiContract>>,
  portRef: string,
  location: string
): { readonly contract: ParsedOpenApiContract; readonly operation: ParsedOpenApiOperation } {
  const dotIdx = portRef.indexOf(".");
  if (dotIdx <= 0) {
    throw new SkeletonCompileError(
      "UNKNOWN_CONTRACT_OR_OPERATION",
      `Expected '<contractAlias>.<operationId>', got '${portRef}'`,
      location
    );
  }
  const alias = portRef.slice(0, dotIdx);
  const opId = portRef.slice(dotIdx + 1);
  const contract = contracts[alias];
  if (!contract) {
    throw new SkeletonCompileError("UNKNOWN_CONTRACT_OR_OPERATION", `Unknown contract alias '${alias}'`, location);
  }
  const operation = contract.operations[opId];
  if (!operation) {
    throw new SkeletonCompileError(
      "UNKNOWN_CONTRACT_OR_OPERATION",
      `Operation '${opId}' not found in contract '${alias}'`,
      location
    );
  }
  return { contract, operation };
}

export function resolveOpenApiMessageSchemaFields(
  contracts: Readonly<Record<string, ParsedOpenApiContract>>,
  specObj: JsonObj,
  location: string
): Readonly<Record<string, CompiledFieldDescriptor>> | undefined {
  const schemaRef =
    typeof specObj["$fromSchema"] === "string"
      ? specObj["$fromSchema"]
      : typeof specObj["schema"] === "string"
        ? specObj["schema"]
        : undefined;
  if (schemaRef) {
    return resolveSchemaRefFields(schemaRef, contracts, `${location}.$fromSchema`);
  }

  const opRef =
    typeof specObj["$fromOperation"] === "string"
      ? specObj["$fromOperation"]
      : typeof specObj["operation"] === "string"
        ? specObj["operation"]
        : undefined;
  if (opRef) {
    const { operation } = resolveContractOperation(contracts, opRef, `${location}.$fromOperation`);
    const fields = operation.requestSchema ?? operation.responseSchema;
    if (!fields) {
      throw new SkeletonCompileError(
        "UNKNOWN_CONTRACT_OR_OPERATION",
        `OpenAPI message operation '${opRef}' has neither a JSON requestBody nor a JSON response schema`,
        location
      );
    }
    return fields;
  }

  return undefined;
}

export function compilePortDeltaPlan(
  targetFields: readonly string[],
  rawDelta: JsonObj | undefined,
  requiredExtensionsOut: Set<string>
): CompiledDeltaPlan {
  let whitelist = [...targetFields];
  const renames: Record<string, string> = {};
  const defaults: Record<string, unknown> = {};
  const constants: Record<string, unknown> = {};
  const enumMaps: Record<string, Record<string, string>> = {};
  let customMapper: string | undefined;

  if (rawDelta) {
    if (Array.isArray(rawDelta["include"])) {
      const inc = new Set(rawDelta["include"] as readonly string[]);
      whitelist = whitelist.filter((f) => inc.has(f));
    }
    if (Array.isArray(rawDelta["exclude"])) {
      const exc = new Set(rawDelta["exclude"] as readonly string[]);
      whitelist = whitelist.filter((f) => !exc.has(f));
    }
    if (rawDelta["rename"] && typeof rawDelta["rename"] === "object") {
      for (const [src, dst] of Object.entries(rawDelta["rename"] as JsonObj)) {
        renames[src] = String(dst);
      }
    }
    if (rawDelta["defaults"] && typeof rawDelta["defaults"] === "object") {
      Object.assign(defaults, structuredClone(rawDelta["defaults"]));
    }
    if (rawDelta["constants"] && typeof rawDelta["constants"] === "object") {
      Object.assign(constants, structuredClone(rawDelta["constants"]));
    }
    if (rawDelta["enumMap"] && typeof rawDelta["enumMap"] === "object") {
      for (const [field, mapObj] of Object.entries(rawDelta["enumMap"] as JsonObj)) {
        const cleanMap: Record<string, string> = {};
        for (const [k, v] of Object.entries(mapObj as JsonObj)) {
          cleanMap[k] = String(v);
        }
        enumMaps[field] = cleanMap;
      }
    }
    if (typeof rawDelta["customMapper"] === "string") {
      customMapper = rawDelta["customMapper"];
      requiredExtensionsOut.add(customMapper);
    }
  }

  return {
    targetWhitelist: whitelist,
    renames,
    defaults,
    constants,
    enumMaps,
    customMapper
  };
}
