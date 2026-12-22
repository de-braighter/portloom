import { evaluateDecisionTable } from "./decision-engine.js";
import {
  columnLettersToNumber,
  columnNumberToLetters,
  inspectOpenXmlWorkbook,
  parseOpenXmlWorkbookTables
} from "./openxml-workbook.js";
import type { ExtensionPort } from "./ports.js";
import type { CompiledDecisionTablePlan, JsonLogicAst, JsonObj } from "./skeleton-types.js";

export function getPathValue(root: unknown, dottedPath: string): unknown {
  if (dottedPath === "") return root;
  const parts = dottedPath.split(".");
  let cursor: unknown = root;
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return undefined;
    if (typeof cursor === "string" && part === "length") {
      return cursor.length;
    }
    if (Array.isArray(cursor)) {
      if (part === "length") return cursor.length;
      const idx = Number(part);
      cursor = Number.isInteger(idx) ? cursor[idx] : undefined;
      continue;
    }
    if (typeof cursor === "object") {
      cursor = (cursor as JsonObj)[part];
      continue;
    }
    return undefined;
  }
  return cursor;
}

export function isTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

function toNumber(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : 0;
}

function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(",")}]`;
  }
  const obj = value as JsonObj;
  const sortedKeys = Object.keys(obj).sort();
  return `{${sortedKeys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`)
    .join(",")}}`;
}

function computeFnv1a64Hex(input: unknown): string {
  const text = typeof input === "string" ? input : canonicalStringify(input);
  let h1 = 2166136261 >>> 0;
  let h2 = 374761393 >>> 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ code, 16777619) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function splitCsvLine(line: string, separator: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (line.startsWith(separator, i)) {
      cells.push(current.trim());
      current = "";
      i += separator.length - 1;
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTabularCsv(rawText: unknown, rawOpts: unknown): JsonObj[] {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  const opts =
    rawOpts && typeof rawOpts === "object" && !Array.isArray(rawOpts) ? (rawOpts as JsonObj) : {};
  const separator =
    typeof opts["separator"] === "string" && opts["separator"].length > 0 ? opts["separator"] : ",";
  const maxRows = Math.max(1, Math.min(25_000, Math.trunc(toNumber(opts["maxRows"] ?? 10_000))));
  const allowedSet = Array.isArray(opts["allowedColumns"])
    ? new Set(opts["allowedColumns"].map((c) => String(c ?? "").trim()).filter(Boolean))
    : undefined;

  const rawLines = text.split(/\r?\n/);
  let header: string[] | undefined;
  const rows: JsonObj[] = [];

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx] ?? "";
    if (!rawLine.trim()) continue;
    if (!header) {
      header = splitCsvLine(rawLine, separator);
      continue;
    }
    if (rows.length >= maxRows) break;
    const values = splitCsvLine(rawLine, separator);
    const cells: JsonObj = {};
    for (let colIdx = 0; colIdx < header.length; colIdx++) {
      const colName = header[colIdx] ?? "";
      if (!colName) continue;
      if (allowedSet && !allowedSet.has(colName)) continue;
      cells[colName] = values[colIdx] ?? "";
    }
    rows.push({
      line: lineIdx + 1,
      cells
    });
  }
  return rows;
}

const SEVERITY_RANK: Readonly<Record<string, number>> = {
  error: 0,
  warning: 1,
  info: 2
};

function compareSortKeys(a: unknown, b: unknown, desc: boolean): number {
  const dir = desc ? -1 : 1;
  if (typeof a === "number" && typeof b === "number") {
    return (a - b) * dir;
  }
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  if (sa < sb) return -1 * dir;
  if (sa > sb) return 1 * dir;
  return 0;
}

function deterministicFisherYatesSample(items: readonly unknown[], size: number, seedText: string): unknown[] {
  const maxCount = Math.max(0, Math.min(items.length, Math.trunc(size)));
  if (maxCount === 0) return [];
  let state = 2166136261 >>> 0;
  for (let i = 0; i < seedText.length; i++) {
    state = Math.imul(state ^ seedText.charCodeAt(i), 16777619) >>> 0;
  }
  if (state === 0) state = 0x9e3779b9;
  const nextRand = (): number => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4294967296;
  };
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy.slice(0, maxCount);
}

function evaluateCapCascade(rawSpec: unknown): JsonObj {
  const spec = (rawSpec && typeof rawSpec === "object" && !Array.isArray(rawSpec) ? rawSpec : {}) as JsonObj;
  const inputLines = Array.isArray(spec["lines"]) ? (spec["lines"] as readonly unknown[]) : [];
  const lines: JsonObj[] = inputLines
    .filter((l): l is JsonObj => Boolean(l && typeof l === "object" && !Array.isArray(l)))
    .map((l) => {
      const amount = toNumber(l["amount"]);
      return { ...l, amount, payable: amount };
    });

  const gross = lines.reduce<number>((acc, l) => acc + toNumber(l["amount"]), 0);
  const reductions: JsonObj[] = [];

  const subCaps = Array.isArray(spec["subCaps"]) ? (spec["subCaps"] as readonly unknown[]) : [];
  for (const rawCap of subCaps) {
    if (!rawCap || typeof rawCap !== "object" || Array.isArray(rawCap)) continue;
    const cap = rawCap as JsonObj;
    if (cap["max"] === null || cap["max"] === undefined) continue;
    const max = toNumber(cap["max"]);
    const idField = typeof cap["idField"] === "string" ? cap["idField"] : undefined;
    const matchSet = new Set(
      (Array.isArray(cap["matchIds"]) ? cap["matchIds"] : []).map((v) => String(v ?? ""))
    );
    const affected = lines.filter((line) => {
      const keyVal = idField
        ? line[idField]
        : line["category"] !== undefined
          ? line["category"]
          : line["id"];
      return matchSet.has(String(keyVal ?? ""));
    });
    const sumPayable = affected.reduce<number>((acc, l) => acc + toNumber(l["payable"]), 0);
    if (sumPayable <= max) continue;
    reductions.push({
      rule: typeof cap["rule"] === "string" ? cap["rule"] : "SUB_CAP",
      text: String(cap["label"] ?? ""),
      amount: sumPayable - max
    });
    const factor = sumPayable > 0 ? max / sumPayable : 0;
    for (const line of affected) {
      line["payable"] = toNumber(line["payable"]) * factor;
    }
  }

  let net = lines.reduce<number>((acc, l) => acc + toNumber(l["payable"]), 0);

  const sliceCaps = Array.isArray(spec["sliceCaps"]) ? (spec["sliceCaps"] as readonly unknown[]) : [];
  for (const rawSlice of sliceCaps) {
    if (!rawSlice || typeof rawSlice !== "object" || Array.isArray(rawSlice)) continue;
    const slice = rawSlice as JsonObj;
    if (slice["max"] === null || slice["max"] === undefined) continue;
    const max = toNumber(slice["max"]);
    const sliceField = String(slice["sliceField"] ?? "");
    if (!sliceField) continue;
    const netSlice = lines.reduce<number>((acc, l) => {
      const amt = toNumber(l["amount"]);
      return acc + (amt > 0 ? toNumber(l["payable"]) * (toNumber(l[sliceField]) / amt) : 0);
    }, 0);
    if (netSlice > max) {
      const cut = netSlice - max;
      reductions.push({
        rule: typeof slice["rule"] === "string" ? slice["rule"] : "SLICE_CAP",
        text: String(slice["label"] ?? ""),
        amount: cut
      });
      net -= cut;
    }
  }

  const rawTotalCap = spec["totalCap"];
  let totalCapMax: number | undefined;
  let totalCapRule = "CAP";
  let totalCapLabel = "Cap exceeded";
  if (typeof rawTotalCap === "number" && Number.isFinite(rawTotalCap)) {
    totalCapMax = rawTotalCap;
  } else if (rawTotalCap && typeof rawTotalCap === "object" && !Array.isArray(rawTotalCap)) {
    const tc = rawTotalCap as JsonObj;
    if (tc["max"] !== null && tc["max"] !== undefined) {
      totalCapMax = toNumber(tc["max"]);
    }
    if (typeof tc["rule"] === "string") totalCapRule = tc["rule"];
    if (typeof tc["label"] === "string") totalCapLabel = tc["label"];
  }

  if (totalCapMax !== undefined && net > totalCapMax) {
    reductions.push({
      rule: totalCapRule,
      text: totalCapLabel,
      amount: net - totalCapMax
    });
    net = totalCapMax;
  }

  return {
    lines,
    gross,
    reductions,
    net,
    ...(totalCapMax !== undefined
      ? {
          cap: totalCapMax,
          utilisation: totalCapMax > 0 ? net / totalCapMax : 0
        }
      : {})
  };
}

function bundleFindingsIntoTasks(
  rawFindings: unknown,
  rawJustifications: unknown,
  defaultOrgId: string,
  bundlePrefix: string
): JsonObj[] {
  const findings = Array.isArray(rawFindings)
    ? rawFindings.filter((f): f is JsonObj => Boolean(f && typeof f === "object" && !Array.isArray(f)))
    : [];
  const justifications =
    rawJustifications && typeof rawJustifications === "object" && !Array.isArray(rawJustifications)
      ? (rawJustifications as Readonly<Record<string, unknown>>)
      : {};

  const groups = new Map<string, JsonObj[]>();
  for (const finding of findings) {
    const rule = String(finding["rule"] ?? "");
    const hasEntryId = typeof finding["entryId"] === "string" && finding["entryId"].length > 0;
    const subjectId =
      !hasEntryId && typeof finding["subjectId"] === "string" && finding["subjectId"].length > 0
        ? finding["subjectId"]
        : undefined;
    const key = subjectId ? `${rule}/${subjectId}` : rule;
    const list = groups.get(key) ?? [];
    list.push(finding);
    groups.set(key, list);
  }

  const tasks: JsonObj[] = [];
  for (const [key, group] of groups.entries()) {
    const first = group[0]!;
    const entryIds = group.flatMap((f) =>
      typeof f["entryId"] === "string" && f["entryId"].length > 0 ? [f["entryId"]] : []
    );
    const firstText = String(first["text"] ?? "");
    const text = entryIds.length > 1 ? `${String(entryIds.length)} ${bundlePrefix}${firstText}` : firstText;
    const rawJust = Object.hasOwn(justifications, key) ? justifications[key] : undefined;
    const justObj =
      rawJust && typeof rawJust === "object" && !Array.isArray(rawJust) ? (rawJust as JsonObj) : undefined;
    const state = !justObj ? "open" : justObj["basis"] === text ? "justified" : "outdated";

    tasks.push({
      key,
      kind: typeof first["kind"] === "string" ? first["kind"] : "finding",
      organisationId:
        typeof first["organisationId"] === "string" && first["organisationId"].length > 0
          ? first["organisationId"]
          : defaultOrgId,
      rule: String(first["rule"] ?? ""),
      title: String(first["title"] ?? ""),
      severity: String(first["severity"] ?? "info"),
      source: String(first["source"] ?? ""),
      remedy: String(first["remedy"] ?? ""),
      text,
      entryIds,
      ...(typeof first["subjectId"] === "string" && first["subjectId"].length > 0
        ? { subjectId: first["subjectId"] }
        : {}),
      state,
      ...(justObj ? { justification: justObj } : {})
    });
  }

  return tasks.sort(
    (a, b) =>
      (SEVERITY_RANK[String(a["severity"] ?? "info")] ?? 2) -
      (SEVERITY_RANK[String(b["severity"] ?? "info")] ?? 2)
  );
}

export function evalJsonLogic(
  ast: JsonLogicAst,
  scope: JsonObj,
  extensions?: ExtensionPort
): unknown {
  if (ast === null || typeof ast !== "object") {
    return ast;
  }
  if (Array.isArray(ast)) {
    return ast.map((item) => evalJsonLogic(item, scope, extensions));
  }

  const keys = Object.keys(ast);
  const op = keys[0];
  if (!op) return ast;
  const rawArgs = (ast as Readonly<Record<string, JsonLogicAst>>)[op]!;

  // Short-circuit control operators before evaluating all arguments
  if (op === "var") {
    const evaluated = evalJsonLogic(rawArgs, scope, extensions);
    if (Array.isArray(evaluated)) {
      const path = String(evaluated[0] ?? "");
      const resolved = getPathValue(scope, path);
      return resolved === undefined ? evaluated[1] : resolved;
    }
    return getPathValue(scope, String(evaluated ?? ""));
  }

  if (op === "and") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    let last: unknown = true;
    for (const item of list) {
      last = evalJsonLogic(item, scope, extensions);
      if (!isTruthy(last)) return last;
    }
    return last;
  }

  if (op === "or") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    let last: unknown = false;
    for (const item of list) {
      last = evalJsonLogic(item, scope, extensions);
      if (isTruthy(last)) return last;
    }
    return last;
  }

  if (op === "if" || op === "?:") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    for (let i = 0; i < list.length - 1; i += 2) {
      if (isTruthy(evalJsonLogic(list[i]!, scope, extensions))) {
        return evalJsonLogic(list[i + 1]!, scope, extensions);
      }
    }
    return list.length % 2 === 1
      ? evalJsonLogic(list[list.length - 1]!, scope, extensions)
      : null;
  }

  if (op === "all" || op === "every" || op === "some" || op === "none") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    const predAst = list[1] ?? true;
    if (!Array.isArray(col)) {
      return op === "some" ? false : true;
    }
    if (op === "all" || op === "every") {
      return col.every((item, index) =>
        isTruthy(evalJsonLogic(predAst, { ...scope, item, index }, extensions))
      );
    }
    if (op === "some") {
      return col.some((item, index) =>
        isTruthy(evalJsonLogic(predAst, { ...scope, item, index }, extensions))
      );
    }
    return !col.some((item, index) =>
      isTruthy(evalJsonLogic(predAst, { ...scope, item, index }, extensions))
    );
  }

  if (op === "updateByKey") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    if (!Array.isArray(col)) return [];
    const keyField = String(evalJsonLogic(list[1] ?? "", scope, extensions) ?? "");
    const matchVal = evalJsonLogic(list[2] ?? null, scope, extensions);
    const rawPatch = list[3];
    if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
      return col;
    }
    return col.map((curItem, index) => {
      if (!curItem || typeof curItem !== "object" || Array.isArray(curItem)) {
        return curItem;
      }
      const itemObj = curItem as JsonObj;
      if (itemObj[keyField] !== matchVal) {
        return itemObj;
      }
      const evaluatedPatch: JsonObj = {};
      const itemScope: JsonObj = { ...scope, item: itemObj, index };
      for (const [pKey, pAst] of Object.entries(rawPatch as Readonly<Record<string, JsonLogicAst>>)) {
        evaluatedPatch[pKey] = evalJsonLogic(pAst, itemScope, extensions);
      }
      return { ...itemObj, ...evaluatedPatch };
    });
  }

  if (op === "let") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const rawBindings = list[0];
    const bodyAst = list[1] ?? null;
    let curScope: JsonObj = { ...scope };
    if (rawBindings && typeof rawBindings === "object" && !Array.isArray(rawBindings)) {
      for (const [varName, bindAst] of Object.entries(rawBindings as Readonly<Record<string, JsonLogicAst>>)) {
        curScope = {
          ...curScope,
          [varName]: evalJsonLogic(bindAst, curScope, extensions)
        };
      }
    }
    return evalJsonLogic(bodyAst, curScope, extensions);
  }

  if (op === "obj") {
    if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      return {};
    }
    const out: JsonObj = {};
    for (const [k, vAst] of Object.entries(rawArgs as Readonly<Record<string, JsonLogicAst>>)) {
      const val = evalJsonLogic(vAst, scope, extensions);
      if (val !== undefined) {
        out[k] = val;
      }
    }
    return out;
  }

  if (op === "applyCaps") {
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      const specObj = rawArgs as Readonly<Record<string, JsonLogicAst>>;
      if (!Object.hasOwn(specObj, "obj") && !Object.hasOwn(specObj, "var")) {
        const evaluatedSpec: JsonObj = {};
        for (const [k, vAst] of Object.entries(specObj)) {
          evaluatedSpec[k] = evalJsonLogic(vAst, scope, extensions);
        }
        return evaluateCapCascade(evaluatedSpec);
      }
    }
    const argVal = Array.isArray(rawArgs)
      ? evalJsonLogic(rawArgs[0] ?? null, scope, extensions)
      : evalJsonLogic(rawArgs, scope, extensions);
    return evaluateCapCascade(argVal);
  }

  if (op === "filter" || op === "map" || op === "flatMap") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    const iterAst = list[1] ?? null;
    if (!Array.isArray(col)) return [];
    if (op === "filter") {
      return col.filter((item, index) =>
        isTruthy(evalJsonLogic(iterAst ?? true, { ...scope, item, index }, extensions))
      );
    }
    if (op === "map") {
      return col.map((item, index) =>
        evalJsonLogic(iterAst, { ...scope, item, index }, extensions)
      );
    }
    const flattened: unknown[] = [];
    for (let index = 0; index < col.length; index++) {
      const res = evalJsonLogic(iterAst, { ...scope, item: col[index], index }, extensions);
      if (Array.isArray(res)) {
        flattened.push(...res);
      } else if (res !== null && res !== undefined) {
        flattened.push(res);
      }
    }
    return flattened;
  }

  if (op === "find") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    const predAst = list[1] ?? true;
    if (Array.isArray(col)) {
      for (let index = 0; index < col.length; index++) {
        const item = col[index];
        if (isTruthy(evalJsonLogic(predAst, { ...scope, item, index }, extensions))) {
          return item;
        }
      }
    }
    return list[2] !== undefined ? evalJsonLogic(list[2], scope, extensions) : null;
  }

  if (op === "distinct") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    if (!Array.isArray(col)) return [];
    const keyAst = list[1];
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (let index = 0; index < col.length; index++) {
      const item = col[index];
      const keyVal =
        keyAst !== undefined
          ? String(evalJsonLogic(keyAst, { ...scope, item, index }, extensions) ?? "")
          : JSON.stringify(item);
      if (!seen.has(keyVal)) {
        seen.add(keyVal);
        out.push(item);
      }
    }
    return out;
  }

  if (op === "fromEntries") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    if (!Array.isArray(col)) return {};
    const keyAst = list[1];
    const valAst = list[2];
    const out: JsonObj = {};
    for (let index = 0; index < col.length; index++) {
      const item = col[index];
      if (keyAst !== undefined) {
        const itemScope: JsonObj = { ...scope, item, index };
        const k = String(evalJsonLogic(keyAst, itemScope, extensions) ?? "");
        if (k) {
          out[k] = valAst !== undefined ? evalJsonLogic(valAst, itemScope, extensions) : item;
        }
      } else if (Array.isArray(item) && item.length >= 2) {
        const k = String(item[0] ?? "");
        if (k) out[k] = item[1];
      } else if (item && typeof item === "object") {
        const pair = item as JsonObj;
        const k = String(pair["key"] ?? "");
        if (k) out[k] = pair["value"];
      }
    }
    return out;
  }

  if (op === "groupBy") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    if (!Array.isArray(col)) return [];
    const keyAst = list[1] ?? "";
    const aggAst = list[2];
    const buckets = new Map<string, unknown[]>();
    for (let index = 0; index < col.length; index++) {
      const item = col[index];
      const gKey = String(evalJsonLogic(keyAst, { ...scope, item, index }, extensions) ?? "");
      const bucket = buckets.get(gKey) ?? [];
      bucket.push(item);
      buckets.set(gKey, bucket);
    }
    const results: unknown[] = [];
    for (const [groupKey, items] of buckets.entries()) {
      if (aggAst !== undefined) {
        results.push(
          evalJsonLogic(
            aggAst,
            { ...scope, groupKey, items, count: items.length },
            extensions
          )
        );
      } else {
        results.push({ key: groupKey, items, count: items.length });
      }
    }
    return results;
  }

  if (op === "sortBy") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    if (!Array.isArray(col)) return [];
    const keyAst = list[1];
    const dirStr = String(
      list[2] !== undefined ? (evalJsonLogic(list[2], scope, extensions) ?? "ASC") : "ASC"
    ).toUpperCase();
    const desc = dirStr === "DESC";
    const decorated = col.map((item, index) => ({
      item,
      index,
      key:
        keyAst !== undefined
          ? evalJsonLogic(keyAst, { ...scope, item, index }, extensions)
          : item
    }));
    decorated.sort((a, b) => compareSortKeys(a.key, b.key, desc) || a.index - b.index);
    return decorated.map((d) => d.item);
  }

  if (op === "reduce") {
    const list = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
    const col = evalJsonLogic(list[0] ?? null, scope, extensions);
    const stepAst = list[1] ?? null;
    let acc: unknown = list[2] !== undefined ? evalJsonLogic(list[2], scope, extensions) : null;
    if (!Array.isArray(col)) return acc;
    for (let index = 0; index < col.length; index++) {
      acc = evalJsonLogic(stepAst, { ...scope, acc, item: col[index], index }, extensions);
    }
    return acc;
  }

  if (op === "evalFindings") {
    const spec = (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? rawArgs
      : {}) as Readonly<Record<string, JsonLogicAst>>;
    const rawRules = Array.isArray(spec["rules"]) ? spec["rules"] : [];
    const activeIdsVal =
      spec["activeRuleIds"] !== undefined
        ? evalJsonLogic(spec["activeRuleIds"], scope, extensions)
        : undefined;
    const activeSet = Array.isArray(activeIdsVal)
      ? new Set(activeIdsVal.map((v) => String(v ?? "")))
      : undefined;
    const sevOverridesVal =
      spec["severityOverrides"] !== undefined
        ? evalJsonLogic(spec["severityOverrides"], scope, extensions)
        : undefined;
    const sevOverrides =
      sevOverridesVal && typeof sevOverridesVal === "object" && !Array.isArray(sevOverridesVal)
        ? (sevOverridesVal as Readonly<Record<string, unknown>>)
        : undefined;
    const defaultOrgVal =
      spec["organisationId"] !== undefined
        ? evalJsonLogic(spec["organisationId"], scope, extensions)
        : undefined;
    const defaultOrgStr =
      typeof defaultOrgVal === "string" && defaultOrgVal.length > 0 ? defaultOrgVal : undefined;

    const collected: JsonObj[] = [];
    for (const rawRule of rawRules) {
      if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) continue;
      const rSpec = rawRule as Readonly<Record<string, JsonLogicAst>>;
      const ruleId = String(rSpec["id"] ?? "");
      if (!ruleId || (activeSet && !activeSet.has(ruleId))) continue;

      const evalInContext = (curScope: JsonObj): void => {
        if (rSpec["when"] !== undefined && !isTruthy(evalJsonLogic(rSpec["when"], curScope, extensions))) {
          return;
        }
        const baseTitle = String(
          rSpec["title"] !== undefined ? (evalJsonLogic(rSpec["title"], curScope, extensions) ?? ruleId) : ruleId
        );
        const overrideSev =
          sevOverrides && typeof sevOverrides[ruleId] === "string" && sevOverrides[ruleId]
            ? String(sevOverrides[ruleId])
            : undefined;
        const baseSeverity =
          overrideSev ??
          String(
            rSpec["severity"] !== undefined
              ? (evalJsonLogic(rSpec["severity"], curScope, extensions) ?? "error")
              : "error"
          );
        const baseLevel = String(
          rSpec["level"] !== undefined
            ? (evalJsonLogic(rSpec["level"], curScope, extensions) ?? "organisation")
            : "organisation"
        );
        const baseSource = String(
          rSpec["source"] !== undefined ? (evalJsonLogic(rSpec["source"], curScope, extensions) ?? "") : ""
        );
        const baseRemedy = String(
          rSpec["remedy"] !== undefined ? (evalJsonLogic(rSpec["remedy"], curScope, extensions) ?? "") : ""
        );

        if (rSpec["emit"] !== undefined) {
          const emitted = evalJsonLogic(rSpec["emit"], curScope, extensions);
          const list = Array.isArray(emitted) ? emitted : emitted ? [emitted] : [];
          for (const item of list) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const itemObj = item as JsonObj;
            collected.push({
              rule: ruleId,
              title: typeof itemObj["title"] === "string" ? itemObj["title"] : baseTitle,
              severity:
                overrideSev ??
                (typeof itemObj["severity"] === "string" ? itemObj["severity"] : baseSeverity),
              level: typeof itemObj["level"] === "string" ? itemObj["level"] : baseLevel,
              source: typeof itemObj["source"] === "string" ? itemObj["source"] : baseSource,
              remedy: typeof itemObj["remedy"] === "string" ? itemObj["remedy"] : baseRemedy,
              text: String(itemObj["text"] ?? ""),
              ...(typeof itemObj["entryId"] === "string" && itemObj["entryId"]
                ? { entryId: itemObj["entryId"] }
                : {}),
              ...(typeof itemObj["subjectId"] === "string" && itemObj["subjectId"]
                ? { subjectId: itemObj["subjectId"] }
                : {}),
              ...(typeof itemObj["organisationId"] === "string" && itemObj["organisationId"]
                ? { organisationId: itemObj["organisationId"] }
                : defaultOrgStr
                  ? { organisationId: defaultOrgStr }
                  : {})
            });
          }
          return;
        }

        const text = String(
          rSpec["text"] !== undefined ? (evalJsonLogic(rSpec["text"], curScope, extensions) ?? "") : ""
        );
        const entryIdVal =
          rSpec["entryId"] !== undefined ? evalJsonLogic(rSpec["entryId"], curScope, extensions) : undefined;
        const subjectIdVal =
          rSpec["subjectId"] !== undefined ? evalJsonLogic(rSpec["subjectId"], curScope, extensions) : undefined;
        const orgIdVal =
          rSpec["organisationId"] !== undefined
            ? evalJsonLogic(rSpec["organisationId"], curScope, extensions)
            : defaultOrgStr;

        collected.push({
          rule: ruleId,
          title: baseTitle,
          severity: baseSeverity,
          level: baseLevel,
          source: baseSource,
          remedy: baseRemedy,
          text,
          ...(typeof entryIdVal === "string" && entryIdVal.length > 0 ? { entryId: entryIdVal } : {}),
          ...(typeof subjectIdVal === "string" && subjectIdVal.length > 0 ? { subjectId: subjectIdVal } : {}),
          ...(typeof orgIdVal === "string" && orgIdVal.length > 0 ? { organisationId: orgIdVal } : {})
        });
      };

      if (rSpec["forEach"] !== undefined) {
        const targetCol = evalJsonLogic(rSpec["forEach"], scope, extensions);
        if (Array.isArray(targetCol)) {
          for (let index = 0; index < targetCol.length; index++) {
            evalInContext({ ...scope, item: targetCol[index], index });
          }
        }
      } else {
        evalInContext(scope);
      }
    }

    return collected.sort(
      (a, b) =>
        (SEVERITY_RANK[String(a["severity"] ?? "info")] ?? 2) -
        (SEVERITY_RANK[String(b["severity"] ?? "info")] ?? 2)
    );
  }

  // Inline compiled DMN Decision Table evaluation (preserves lazy row condition & result evaluation!)
  if (op === "evalDecision") {
    const plan = rawArgs as unknown as CompiledDecisionTablePlan;
    return evaluateDecisionTable(plan, scope, extensions).outcome;
  }

  const argsList = Array.isArray(rawArgs)
    ? rawArgs.map((arg) => evalJsonLogic(arg, scope, extensions))
    : [evalJsonLogic(rawArgs, scope, extensions)];

  switch (op) {
    case "!":
      return !isTruthy(argsList[0]);
    case "!!":
      return isTruthy(argsList[0]);
    case "===":
      return argsList[0] === argsList[1];
    case "!==":
      return argsList[0] !== argsList[1];
    case "==":
      // eslint-disable-next-line eqeqeq
      return argsList[0] == argsList[1];
    case "!=":
      // eslint-disable-next-line eqeqeq
      return argsList[0] != argsList[1];
    case "<":
      if (argsList.length === 3) {
        return toNumber(argsList[0]) < toNumber(argsList[1]) && toNumber(argsList[1]) < toNumber(argsList[2]);
      }
      return toNumber(argsList[0]) < toNumber(argsList[1]);
    case "<=":
      if (argsList.length === 3) {
        return toNumber(argsList[0]) <= toNumber(argsList[1]) && toNumber(argsList[1]) <= toNumber(argsList[2]);
      }
      return toNumber(argsList[0]) <= toNumber(argsList[1]);
    case ">":
      return toNumber(argsList[0]) > toNumber(argsList[1]);
    case ">=":
      return toNumber(argsList[0]) >= toNumber(argsList[1]);
    case "+":
      return argsList.reduce<number>((acc, cur) => acc + toNumber(cur), 0);
    case "-":
      return argsList.length === 1
        ? -toNumber(argsList[0])
        : toNumber(argsList[0]) - toNumber(argsList[1]);
    case "*":
      return argsList.reduce<number>((acc, cur) => acc * toNumber(cur), 1);
    case "/":
      return toNumber(argsList[1]) === 0 ? 0 : toNumber(argsList[0]) / toNumber(argsList[1]);
    case "%":
      return toNumber(argsList[1]) === 0 ? 0 : toNumber(argsList[0]) % toNumber(argsList[1]);
    case "min":
      return Math.min(...argsList.map(toNumber));
    case "max":
      return Math.max(...argsList.map(toNumber));
    case "in": {
      const [needle, haystack] = argsList;
      if (Array.isArray(haystack)) return haystack.includes(needle);
      if (typeof haystack === "string") return haystack.includes(String(needle ?? ""));
      return false;
    }
    case "cat":
      return argsList.map((v) => (v === null || v === undefined ? "" : String(v))).join("");
    case "substr": {
      const str = String(argsList[0] ?? "");
      const start = toNumber(argsList[1]);
      if (argsList[2] === undefined) {
        return start < 0 ? str.slice(start) : str.slice(start);
      }
      const len = toNumber(argsList[2]);
      const begin = start < 0 ? Math.max(0, str.length + start) : start;
      return len < 0 ? str.slice(begin, str.length + len) : str.slice(begin, begin + len);
    }
    case "missing": {
      const paths = Array.isArray(argsList[0]) ? argsList[0] : argsList;
      return paths.filter((p) => {
        const val = getPathValue(scope, String(p));
        return val === undefined || val === null || val === "";
      });
    }

    // --- 4 Controlled USM Pure Aggregate Operators ---
    case "len": {
      const target = argsList[0];
      if (typeof target === "string" || Array.isArray(target)) return target.length;
      return 0;
    }
    case "count": {
      const target = argsList[0];
      return Array.isArray(target) ? target.length : 0;
    }
    case "sum": {
      const [collection, field] = argsList;
      if (!Array.isArray(collection)) return 0;
      return collection.reduce<number>((acc, item) => {
        const val = typeof field === "string" ? getPathValue(item, field) : item;
        return acc + toNumber(val);
      }, 0);
    }
    case "sumMap": {
      // sumMap: [itemsArray, "*" | "+", fieldA, fieldB]
      const [collection, combineOp, fieldA, fieldB] = argsList;
      if (!Array.isArray(collection)) return 0;
      return collection.reduce<number>((acc, item) => {
        const a = toNumber(getPathValue(item, String(fieldA)));
        const b = toNumber(getPathValue(item, String(fieldB)));
        const term = combineOp === "+" ? a + b : a * b;
        return acc + term;
      }, 0);
    }
    case "coalesce": {
      for (const candidate of argsList) {
        if (candidate !== null && candidate !== undefined) return candidate;
      }
      return null;
    }
    case "merge": {
      if (Array.isArray(argsList[0])) {
        const outArr: unknown[] = [];
        for (const part of argsList) {
          if (Array.isArray(part)) outArr.push(...part);
        }
        return outArr;
      }
      const outObj: JsonObj = {};
      for (const part of argsList) {
        if (part && typeof part === "object" && !Array.isArray(part)) {
          Object.assign(outObj, part);
        }
      }
      return outObj;
    }
    case "append": {
      const base = Array.isArray(argsList[0]) ? argsList[0] : [];
      return [...base, ...argsList.slice(1)];
    }
    case "slice": {
      const base = Array.isArray(argsList[0]) ? argsList[0] : [];
      const start = Math.trunc(toNumber(argsList[1] ?? 0));
      const end = argsList[2] !== undefined ? Math.trunc(toNumber(argsList[2])) : undefined;
      return base.slice(start, end);
    }
    case "get": {
      const [target, rawKey, fallback] = argsList;
      if (target === null || target === undefined) {
        return fallback !== undefined ? fallback : null;
      }
      const keyStr = String(rawKey ?? "");
      if (typeof target === "object" && !Array.isArray(target) && Object.hasOwn(target, keyStr)) {
        const direct = (target as JsonObj)[keyStr];
        return direct !== undefined ? direct : (fallback !== undefined ? fallback : null);
      }
      const resolved = getPathValue(target, keyStr);
      return resolved !== undefined ? resolved : (fallback !== undefined ? fallback : null);
    }
    case "setKey": {
      const [target, rawKey, val] = argsList;
      const base =
        target && typeof target === "object" && !Array.isArray(target) ? (target as JsonObj) : {};
      const keyStr = String(rawKey ?? "");
      if (!keyStr) return { ...base };
      return { ...base, [keyStr]: val };
    }
    case "omitKey": {
      const [target, rawKey] = argsList;
      if (!target || typeof target !== "object" || Array.isArray(target)) return {};
      const keyStr = String(rawKey ?? "");
      const out: JsonObj = {};
      for (const [k, v] of Object.entries(target as JsonObj)) {
        if (k !== keyStr) out[k] = v;
      }
      return out;
    }
    case "keys": {
      const target = argsList[0];
      return target && typeof target === "object" && !Array.isArray(target)
        ? Object.keys(target as JsonObj)
        : [];
    }
    case "values": {
      const target = argsList[0];
      return target && typeof target === "object" && !Array.isArray(target)
        ? Object.values(target as JsonObj)
        : [];
    }
    case "entries": {
      const target = argsList[0];
      return target && typeof target === "object" && !Array.isArray(target)
        ? Object.entries(target as JsonObj).map(([key, value]) => ({ key, value }))
        : [];
    }
    case "round": {
      const num = toNumber(argsList[0]);
      const decimals = Math.max(0, Math.min(8, Math.trunc(toNumber(argsList[1] ?? 0))));
      const factor = 10 ** decimals;
      return Math.round((num + Number.EPSILON) * factor) / factor;
    }
    case "abs":
      return Math.abs(toNumber(argsList[0]));
    case "ceil":
      return Math.ceil(toNumber(argsList[0]));
    case "floor":
      return Math.floor(toNumber(argsList[0]));
    case "startsWith":
      return String(argsList[0] ?? "").startsWith(String(argsList[1] ?? ""));
    case "trim":
      return String(argsList[0] ?? "").trim();
    case "lower":
      return String(argsList[0] ?? "").toLowerCase();
    case "upper":
      return String(argsList[0] ?? "").toUpperCase();
    case "indexOf": {
      const [needle, haystack] = argsList;
      if (Array.isArray(haystack)) return haystack.indexOf(needle);
      if (typeof haystack === "string") return haystack.indexOf(String(needle ?? ""));
      return -1;
    }
    case "range": {
      const count = Math.max(0, Math.min(10_000, Math.trunc(toNumber(argsList[0] ?? 0))));
      const arr: number[] = [];
      for (let i = 0; i < count; i++) arr.push(i);
      return arr;
    }
    case "padStart": {
      const s = String(argsList[0] ?? "");
      const targetLen = Math.max(0, Math.min(256, Math.trunc(toNumber(argsList[1] ?? 0))));
      const padChar = argsList[2] !== undefined ? String(argsList[2] ?? " ") : "0";
      return s.padStart(targetLen, padChar || " ");
    }
    case "toNum": {
      const raw = argsList[0];
      const fallback = argsList[1] !== undefined ? argsList[1] : null;
      if (typeof raw === "number") return Number.isFinite(raw) ? raw : fallback;
      if (typeof raw === "string") {
        const cleaned = raw.trim().replace(",", ".");
        if (!cleaned) return fallback;
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : fallback;
      }
      return fallback;
    }
    case "hashKey":
      return computeFnv1a64Hex(argsList[0]);
    case "parseCsv":
      return parseTabularCsv(argsList[0], argsList[1]);
    case "parseXlsx":
      return parseOpenXmlWorkbookTables(
        String(argsList[0] ?? ""),
        argsList[1] && typeof argsList[1] === "object" && !Array.isArray(argsList[1])
          ? (argsList[1] as { readonly forbidVba?: boolean; readonly maxRow?: number; readonly maxColumn?: number })
          : undefined
      );
    case "inspectWorkbook":
      return inspectOpenXmlWorkbook(
        String(argsList[0] ?? ""),
        argsList[1] && typeof argsList[1] === "object" && !Array.isArray(argsList[1])
          ? (argsList[1] as { readonly forbidVba?: boolean; readonly includeSheets?: readonly string[] })
          : undefined
      );
    case "colLetters":
      return columnNumberToLetters(toNumber(argsList[0]));
    case "colNumber":
      return columnLettersToNumber(String(argsList[0] ?? "A"));
    case "join": {
      const arr = argsList[0];
      const sep = argsList[1] !== undefined ? String(argsList[1] ?? "") : ", ";
      return Array.isArray(arr) ? arr.map((v) => (v === null || v === undefined ? "" : String(v))).join(sep) : "";
    }
    case "split":
      return String(argsList[0] ?? "").split(String(argsList[1] ?? ","));
    case "regexMatch": {
      const text = String(argsList[0] ?? "").slice(0, 8192);
      const pattern = String(argsList[1] ?? "");
      if (!pattern || pattern.length > 256) return false;
      const rawFlags = String(argsList[2] ?? "");
      const safeFlags = [...new Set([...rawFlags].filter((c) => c === "i" || c === "m"))].join("");
      try {
        return new RegExp(pattern, safeFlags).test(text);
      } catch {
        return false;
      }
    }
    case "daysBetween": {
      const fromMs = Date.parse(String(argsList[0] ?? ""));
      const toMs = Date.parse(String(argsList[1] ?? ""));
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
      return Math.round((toMs - fromMs) / 86_400_000);
    }
    case "isoWeek": {
      const dateStr = String(argsList[0] ?? "").slice(0, 10);
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
      if (!match) return null;
      const y = Number(match[1]);
      const m = Number(match[2]);
      const d = Number(match[3]);
      const utc = new Date(Date.UTC(y, m - 1, d));
      if (
        !Number.isFinite(utc.getTime()) ||
        utc.getUTCFullYear() !== y ||
        utc.getUTCMonth() !== m - 1 ||
        utc.getUTCDate() !== d
      ) {
        return null;
      }
      utc.setUTCDate(utc.getUTCDate() + 4 - (utc.getUTCDay() || 7));
      const isoYear = utc.getUTCFullYear();
      const week = Math.ceil(((utc.getTime() - Date.UTC(isoYear, 0, 1)) / 86_400_000 + 1) / 7);
      return {
        year: isoYear,
        week,
        iso: `${isoYear}-W${String(week).padStart(2, "0")}`
      };
    }
    case "deterministicSample": {
      const col = Array.isArray(argsList[0]) ? argsList[0] : [];
      const size = toNumber(argsList[1] ?? 1);
      const seed = String(argsList[2] ?? "0");
      return deterministicFisherYatesSample(col, size, seed);
    }
    case "bundleFindingsToTasks":
      return bundleFindingsIntoTasks(
        argsList[0],
        argsList[1],
        String(argsList[2] ?? ""),
        argsList[3] !== undefined ? String(argsList[3] ?? "") : "Einträge: "
      );
    case "customFn": {
      const [fnName, ...fnArgs] = argsList;
      if (!extensions) throw new Error(`ExtensionPort required for customFn '${String(fnName)}'`);
      return extensions.callFunction(String(fnName), fnArgs);
    }
    default:
      throw new Error(`Unsupported JSONLogic operator: '${op}'`);
  }
}

export function evalPredicate(
  ast: JsonLogicAst | undefined,
  scope: JsonObj,
  extensions?: ExtensionPort
): boolean {
  if (ast === undefined) return true;
  return isTruthy(evalJsonLogic(ast, scope, extensions));
}
