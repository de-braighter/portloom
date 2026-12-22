import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { McpAgentSnapshot, UsmMcpAgentAdapter } from "../adapters/frontend/mcp-agent-adapter.js";
import { deepEqual } from "../kernel/delta-projector.js";
import { evalJsonLogic, getPathValue, isTruthy } from "../kernel/json-logic.js";
import { inspectOpenXmlWorkbook } from "../kernel/openxml-workbook.js";
import type { PrincipalContext } from "../kernel/ports.js";
import type { HttpCallPlan, JsonLogicAst, JsonObj } from "../kernel/skeleton-types.js";
import { desugarJsonLogicInput, isFormulaString } from "../linker/expr-dsl.js";
import { parseOpenApiContract, toHttpCallPlan } from "../linker/schema-folder.js";

const SAMPLE_MINIMAL_PDF =
  "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\nxref\n0 3\n0000000000 65535 f \ntrailer << /Root 1 0 R /Size 3 >>\nstartxref\n110\n%%EOF\n";

export interface VerificationActorSpec {
  readonly subject: string;
  readonly roles: readonly string[];
  readonly tenantId?: string;
  readonly claims?: Readonly<Record<string, unknown>>;
}

export interface VerificationWireMessage {
  readonly topic: string;
  readonly key: string | null;
  readonly value: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface VerificationOutboxRecord {
  readonly eventName: string;
  readonly aggregateType?: string;
  readonly aggregateId?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface VerificationScenarioReport {
  readonly name: string;
  readonly stepsExecuted: number;
  readonly captured: Readonly<Record<string, unknown>>;
}

export interface VerificationSuiteReport {
  readonly suite: string;
  readonly scenarios: readonly VerificationScenarioReport[];
}

export interface VerificationRunnerTarget {
  readonly baseUrls: Readonly<Record<string, string>>;
  readonly authHeaderForActor: (actor: VerificationActorSpec) => Readonly<Record<string, string>>;
  readonly mcpAdapter?: UsmMcpAgentAdapter;
  readonly setActiveFrontendActor?: (actor: VerificationActorSpec) => void;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly publishMessages?: (messages: readonly VerificationWireMessage[]) => Promise<void>;
  readonly readOutbox?: () =>
    | Promise<readonly VerificationOutboxRecord[]>
    | readonly VerificationOutboxRecord[];
  readonly deleteBlob?: (blobId: string) => Promise<void>;
}

export async function runVerificationSuiteFromFile(
  suiteYamlPath: string,
  target: VerificationRunnerTarget
): Promise<VerificationSuiteReport> {
  const absPath = resolve(suiteYamlPath);
  const baseDir = dirname(absPath);
  const suiteDoc = parseYaml(readFileSync(absPath, "utf8")) as JsonObj;

  const contractsRaw = (suiteDoc["contracts"] as JsonObj | undefined) ?? {};
  const contracts: Record<string, JsonObj> = {};
  for (const [alias, cVal] of Object.entries(contractsRaw)) {
    const rel = String((cVal as JsonObj)["openapi"]);
    contracts[alias] = parseYaml(readFileSync(resolve(baseDir, rel), "utf8")) as JsonObj;
  }

  return runVerificationSuite(suiteDoc, contracts, target, baseDir);
}

export async function runVerificationSuite(
  suiteDoc: JsonObj,
  contractDocs: Readonly<Record<string, JsonObj>>,
  target: VerificationRunnerTarget,
  baseDir: string = process.cwd()
): Promise<VerificationSuiteReport> {
  if (suiteDoc["usmVersion"] !== "1.0" || suiteDoc["kind"] !== "VerificationSuite") {
    throw new Error("Expected usmVersion='1.0' and kind='VerificationSuite'");
  }
  const suiteName = String(suiteDoc["suite"] ?? "unnamed-suite");

  const callPlans: Record<string, HttpCallPlan> = {};
  const rawContracts = (suiteDoc["contracts"] as JsonObj | undefined) ?? {};
  const contractAliases = Object.keys(rawContracts);
  for (const [alias, cVal] of Object.entries(rawContracts)) {
    const cObj = cVal as JsonObj;
    const oaDoc = contractDocs[alias];
    if (!oaDoc) throw new Error(`Missing OpenAPI contract '${alias}' for VerificationSuite`);
    const parsed = parseOpenApiContract(
      alias,
      oaDoc,
      typeof cObj["affordanceField"] === "string" ? cObj["affordanceField"] : "_actions",
      typeof cObj["versionField"] === "string" ? cObj["versionField"] : "_version"
    );
    for (const op of Object.values(parsed.operations)) {
      callPlans[`${alias}.${op.operationId}`] = toHttpCallPlan(parsed, op);
    }
  }

  const rawActors = (suiteDoc["actors"] as JsonObj | undefined) ?? {};
  const actors: Record<string, VerificationActorSpec> = {};
  for (const [actorId, aVal] of Object.entries(rawActors)) {
    actors[actorId] = parseActorSpec(actorId, aVal as JsonObj);
  }

  if (Array.isArray(suiteDoc["seedMessages"]) && suiteDoc["seedMessages"].length > 0) {
    if (!target.publishMessages) {
      throw new Error(`[${suiteName}] seedMessages requires publishMessages capability on runner target`);
    }
    const wireBatch = (suiteDoc["seedMessages"] as readonly JsonObj[]).map((m, i) =>
      resolveWireMessageSpec(m, baseDir, `[${suiteName} / seedMessages #${i + 1}]`)
    );
    await target.publishMessages(wireBatch);
  }

  const rawScenarios = (suiteDoc["scenarios"] as readonly JsonObj[] | undefined) ?? [];
  const reports: VerificationScenarioReport[] = [];
  const execCtx: StepExecutionContext = {
    suiteName,
    baseDir,
    defaultContractAlias: contractAliases[0],
    actors,
    callPlans,
    target
  };

  for (const scenario of rawScenarios) {
    const scenarioName = String(scenario["name"] ?? "scenario");
    const steps = (scenario["steps"] as readonly JsonObj[] | undefined) ?? [];
    const captured: Record<string, unknown> = {};
    let stepsExecuted = 0;

    for (let idx = 0; idx < steps.length; idx++) {
      const stepLabel = `[${suiteName} / ${scenarioName} / step #${idx + 1}]`;
      stepsExecuted += await executeStepNode(steps[idx]!, captured, stepLabel, execCtx);
    }

    reports.push({
      name: scenarioName,
      stepsExecuted,
      captured
    });
  }

  return { suite: suiteName, scenarios: reports };
}

interface StepExecutionContext {
  readonly suiteName: string;
  readonly baseDir: string;
  readonly defaultContractAlias: string | undefined;
  readonly actors: Readonly<Record<string, VerificationActorSpec>>;
  readonly callPlans: Readonly<Record<string, HttpCallPlan>>;
  readonly target: VerificationRunnerTarget;
}

function parseActorSpec(fallbackSubject: string, aObj: JsonObj): VerificationActorSpec {
  const claims =
    aObj["claims"] && typeof aObj["claims"] === "object" && !Array.isArray(aObj["claims"])
      ? (aObj["claims"] as Readonly<Record<string, unknown>>)
      : undefined;
  return {
    subject: String(aObj["subject"] ?? fallbackSubject),
    roles: Array.isArray(aObj["roles"]) ? (aObj["roles"] as readonly string[]).map(String) : [],
    ...(typeof aObj["tenantId"] === "string" ? { tenantId: aObj["tenantId"] } : {}),
    ...(claims ? { claims } : {})
  };
}

function resolveWireMessageSpec(
  spec: JsonObj,
  baseDir: string,
  label: string
): VerificationWireMessage {
  const topic = typeof spec["topic"] === "string" ? spec["topic"] : "";
  if (!topic) {
    throw new Error(`${label} Missing required 'topic' on message specification`);
  }
  let payload: unknown;
  if (typeof spec["fromYaml"] === "string") {
    payload = parseYaml(readFileSync(resolve(baseDir, spec["fromYaml"]), "utf8"));
  } else if (spec["value"] !== undefined) {
    payload = spec["value"];
  } else {
    throw new Error(`${label} Message requires either 'fromYaml' or 'value'`);
  }

  let key: string | null = null;
  if (typeof spec["key"] === "string") {
    key = spec["key"];
  } else if (typeof spec["keyField"] === "string") {
    const extracted = getPathValue(payload, spec["keyField"]);
    key = extracted !== undefined && extracted !== null ? String(extracted) : null;
  }

  const rawHeaders =
    spec["headers"] && typeof spec["headers"] === "object" && !Array.isArray(spec["headers"])
      ? (spec["headers"] as JsonObj)
      : {};
  const headers: Record<string, string> = {};
  for (const [hk, hv] of Object.entries(rawHeaders)) {
    headers[hk] = String(hv);
  }

  return {
    topic,
    key,
    value: typeof payload === "string" ? payload : JSON.stringify(payload),
    headers
  };
}

async function executeStepNode(
  rawStep: JsonObj,
  captured: Record<string, unknown>,
  stepLabel: string,
  ctx: StepExecutionContext
): Promise<number> {
  if (rawStep["forEach"] && typeof rawStep["forEach"] === "object") {
    const fe = rawStep["forEach"] as JsonObj;
    const asVar = typeof fe["as"] === "string" ? fe["as"] : "item";
    const resolvedItems = interpolateCaptured(fe["items"], captured, ctx.baseDir);
    if (!Array.isArray(resolvedItems)) {
      throw new Error(`${stepLabel} forEach.items must resolve to an array`);
    }
    const innerSteps = (fe["steps"] as readonly JsonObj[] | undefined) ?? [];
    const hadPrev = Object.prototype.hasOwnProperty.call(captured, asVar);
    const prevVal = captured[asVar];
    let count = 0;

    try {
      for (let itemIdx = 0; itemIdx < resolvedItems.length; itemIdx++) {
        captured[asVar] = resolvedItems[itemIdx];
        if (fe["when"] !== undefined) {
          const interpolatedWhen = desugarJsonLogicInput(
            interpolateCaptured(fe["when"], captured, ctx.baseDir),
            `${stepLabel}.forEach.when`
          );
          if (!isTruthy(evalJsonLogic(interpolatedWhen, captured))) {
            continue;
          }
        }
        for (let innerIdx = 0; innerIdx < innerSteps.length; innerIdx++) {
          const innerLabel = `${stepLabel}[${asVar}#${itemIdx + 1}.${innerIdx + 1}]`;
          count += await executeStepNode(innerSteps[innerIdx]!, captured, innerLabel, ctx);
        }
      }
    } finally {
      if (hadPrev) {
        captured[asVar] = prevVal;
      } else {
        delete captured[asVar];
      }
    }
    return count;
  }

  const step = interpolateCaptured(rawStep, captured, ctx.baseDir) as JsonObj;
  const actor = resolveStepActor(step["actor"], ctx.actors, stepLabel);

  if (step["publishMessage"] !== undefined) {
    if (!ctx.target.publishMessages) {
      throw new Error(`${stepLabel} publishMessage requires publishMessages capability on runner target`);
    }
    const list = Array.isArray(step["publishMessage"])
      ? (step["publishMessage"] as readonly JsonObj[])
      : [step["publishMessage"] as JsonObj];
    const batch = list.map((m, idx) =>
      resolveWireMessageSpec(m, ctx.baseDir, `${stepLabel}/publishMessage#${idx + 1}`)
    );
    await ctx.target.publishMessages(batch);
    return 1;
  }

  if (step["uploadDocument"] && typeof step["uploadDocument"] === "object") {
    await executeUploadDocumentStep(step, actor, ctx, captured, stepLabel);
    return 1;
  }

  if (step["assertWormLocked"] && typeof step["assertWormLocked"] === "object") {
    await executeAssertWormLockedStep(step["assertWormLocked"] as JsonObj, ctx.target, stepLabel);
    return 1;
  }

  if (step["expectOutbox"] && typeof step["expectOutbox"] === "object") {
    await executeExpectOutboxStep(step["expectOutbox"] as JsonObj, ctx.target, stepLabel);
    return 1;
  }

  if (typeof step["callOperation"] === "string") {
    await executeApiStep(step, actor, ctx.callPlans, ctx.target, captured, stepLabel);
    return 1;
  }

  await executeSemanticUiMcpStep(step, actor, ctx.target, captured, stepLabel);
  return 1;
}

function resolveStepActor(
  actorRaw: unknown,
  actors: Readonly<Record<string, VerificationActorSpec>>,
  stepLabel: string
): VerificationActorSpec | undefined {
  if (actorRaw === undefined || actorRaw === null) return undefined;
  if (typeof actorRaw === "string") {
    const found = actors[actorRaw];
    if (!found) {
      throw new Error(`${stepLabel} Unknown actor '${actorRaw}'`);
    }
    return found;
  }
  if (typeof actorRaw === "object" && !Array.isArray(actorRaw)) {
    return parseActorSpec("inline-actor", actorRaw as JsonObj);
  }
  throw new Error(`${stepLabel} Invalid actor specification`);
}

async function executeApiStep(
  step: JsonObj,
  actor: VerificationActorSpec | undefined,
  callPlans: Readonly<Record<string, HttpCallPlan>>,
  target: VerificationRunnerTarget,
  captured: Record<string, unknown>,
  label: string
): Promise<void> {
  const opRef = String(step["callOperation"]);
  const plan = callPlans[opRef];
  if (!plan) throw new Error(`${label} Unknown callOperation '${opRef}'`);

  const baseUrl = target.baseUrls[plan.contractAlias];
  if (!baseUrl) throw new Error(`${label} No baseUrl configured for '${plan.contractAlias}'`);

  const params = (step["params"] as JsonObj | undefined) ?? {};
  let path = plan.pathTemplate;
  for (const pName of plan.pathParams) {
    path = path.replace(`{${pName}}`, encodeURIComponent(String(params[pName] ?? "")));
  }
  const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  if (plan.method === "GET") {
    for (const qName of plan.queryParams) {
      if (params[qName] !== undefined) {
        url.searchParams.set(qName, String(params[qName]));
      }
    }
  }

  const headers: Record<string, string> = {
    Accept: "application/json, application/problem+json, */*",
    ...(actor ? target.authHeaderForActor(actor) : {})
  };
  if (step["ifMatch"] !== undefined) {
    headers["If-Match"] = `"${String(step["ifMatch"])}"`;
  }

  let bodyStr: string | undefined;
  if (step["body"] !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyStr = JSON.stringify(step["body"]);
  }

  const fetchFn = target.fetchImpl ?? globalThis.fetch;
  const res = await fetchFn(url.toString(), {
    method: plan.method,
    headers,
    body: bodyStr
  });

  await verifyHttpResponseAndCapture(
    res,
    step,
    captured,
    label,
    plan.affordanceField
  );
}

async function executeUploadDocumentStep(
  step: JsonObj,
  actor: VerificationActorSpec | undefined,
  ctx: StepExecutionContext,
  captured: Record<string, unknown>,
  label: string
): Promise<void> {
  const up = step["uploadDocument"] as JsonObj;
  const contractAlias =
    typeof up["contract"] === "string" ? up["contract"] : ctx.defaultContractAlias;
  if (!contractAlias) {
    throw new Error(`${label} uploadDocument requires a configured contract in suite.contracts`);
  }
  const baseUrl = ctx.target.baseUrls[contractAlias];
  if (!baseUrl) {
    throw new Error(`${label} No baseUrl configured for '${contractAlias}'`);
  }

  const path =
    typeof up["path"] === "string"
      ? up["path"]
      : `/api/documents/${encodeURIComponent(String(up["slot"] ?? "default"))}`;
  const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const contentType =
    typeof up["contentType"] === "string" ? up["contentType"] : "application/pdf";
  const filename =
    typeof up["filename"] === "string" ? up["filename"] : "document.pdf";

  let payloadBytes: Buffer;
  if (up["samplePdf"] === true) {
    payloadBytes = Buffer.from(SAMPLE_MINIMAL_PDF, "utf8");
  } else if (typeof up["fromFile"] === "string") {
    payloadBytes = readFileSync(resolve(ctx.baseDir, up["fromFile"]));
  } else if (typeof up["base64"] === "string") {
    payloadBytes = Buffer.from(up["base64"], "base64");
  } else {
    payloadBytes = Buffer.from(String(up["content"] ?? ""), "utf8");
  }

  const headers: Record<string, string> = {
    Accept: "application/json, application/problem+json",
    ...(actor ? ctx.target.authHeaderForActor(actor) : {}),
    "Content-Type": contentType,
    "x-usm-filename": filename
  };

  const fetchFn = ctx.target.fetchImpl ?? globalThis.fetch;
  const res = await fetchFn(url.toString(), {
    method: "POST",
    headers,
    body: new Uint8Array(payloadBytes)
  });

  await verifyHttpResponseAndCapture(res, step, captured, label, "_actions");
}

async function verifyHttpResponseAndCapture(
  res: Response,
  step: JsonObj,
  captured: Record<string, unknown>,
  label: string,
  affordanceField: string
): Promise<void> {
  const rawBytes = new Uint8Array(await res.arrayBuffer());
  const rawText = Buffer.from(rawBytes).toString("utf8");
  const contentType = res.headers.get("content-type") ?? "";
  const trimmed = rawText.trim();
  const isJsonResponse =
    contentType.includes("json") ||
    (contentType.length === 0 && (trimmed.startsWith("{") || trimmed.startsWith("[")));

  let body: JsonObj = {};
  if (isJsonResponse && trimmed.length > 0) {
    body = JSON.parse(rawText) as JsonObj;
  }

  if (typeof step["expectStatus"] === "number") {
    assert.equal(
      res.status,
      step["expectStatus"],
      `${label} Expected HTTP ${step["expectStatus"]}, got ${res.status}: ${rawText}`
    );
  }
  if (typeof step["expectContentType"] === "string") {
    assert.equal(
      contentType.includes(step["expectContentType"]),
      true,
      `${label} Expected Content-Type containing '${step["expectContentType"]}', got '${contentType}'`
    );
  }
  if (typeof step["expectProblemCode"] === "string") {
    assert.equal(
      body["code"],
      step["expectProblemCode"],
      `${label} Expected problem code '${step["expectProblemCode"]}', got '${String(body["code"])}'`
    );
  }
  if (step["expectData"] && typeof step["expectData"] === "object") {
    for (const [k, expectedVal] of Object.entries(step["expectData"] as JsonObj)) {
      const actualVal = getPathValue(body, k);
      assert.equal(
        deepEqual(actualVal, expectedVal),
        true,
        `${label} Data mismatch at '${k}': expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(actualVal)}`
      );
    }
  }
  if (step["expectWhere"] !== undefined) {
    assertJsonLogicPredicates(step["expectWhere"], body, label);
  }
  if (typeof step["expectTextStartsWith"] === "string") {
    assert.equal(
      rawText.startsWith(step["expectTextStartsWith"]),
      true,
      `${label} Expected response text to start with '${step["expectTextStartsWith"]}', got '${rawText.slice(0, 64)}'`
    );
  }
  if (Array.isArray(step["expectTextNotContains"])) {
    for (const forbiddenText of step["expectTextNotContains"] as readonly string[]) {
      assert.equal(
        rawText.includes(String(forbiddenText)),
        false,
        `${label} Forbidden PII/substring '${String(forbiddenText)}' found in serialized response`
      );
    }
  }
  if (step["expectWorkbook"] && typeof step["expectWorkbook"] === "object") {
    const wbSpec = step["expectWorkbook"] as JsonObj;
    const inspected = inspectOpenXmlWorkbook(rawBytes, { forbidVba: false });
    assert.equal(
      inspected["ok"],
      true,
      `${label} Expected valid OpenXML workbook (.xlsx/.xlsm), got error: ${String(inspected["error"] ?? "")}`
    );
    if (typeof wbSpec["hasVbaProject"] === "boolean") {
      assert.equal(
        inspected["hasVbaProject"],
        wbSpec["hasVbaProject"],
        `${label} Workbook VBA macro presence mismatch`
      );
    }
    const sheetOrder = (inspected["sheetOrder"] as readonly string[]) ?? [];
    const sheets = (inspected["sheets"] as Readonly<Record<string, Readonly<Record<string, unknown>>>>) ?? {};
    if (Array.isArray(wbSpec["expectSheets"])) {
      for (const reqSheet of wbSpec["expectSheets"] as readonly string[]) {
        assert.equal(
          sheetOrder.includes(reqSheet),
          true,
          `${label} Expected worksheet '${reqSheet}' in [${sheetOrder.join(", ")}]`
        );
      }
    }
    if (wbSpec["expectCells"] && typeof wbSpec["expectCells"] === "object") {
      for (const [sheetKey, expectedCellsVal] of Object.entries(wbSpec["expectCells"] as JsonObj)) {
        const resolvedSheet = sheetKey === "$first" ? (sheetOrder[0] ?? "") : sheetKey;
        const actualSheet = sheets[resolvedSheet] ?? {};
        for (const [cellAddr, expectedCellVal] of Object.entries((expectedCellsVal as JsonObj) ?? {})) {
          assert.equal(
            deepEqual(actualSheet[cellAddr], expectedCellVal),
            true,
            `${label} Workbook cell mismatch at '${resolvedSheet}!${cellAddr}': expected ${JSON.stringify(expectedCellVal)}, got ${JSON.stringify(actualSheet[cellAddr])}`
          );
        }
      }
    }
  }
  if (step["captureBase64"] && typeof step["captureBase64"] === "string") {
    captured[step["captureBase64"]] = Buffer.from(rawBytes).toString("base64");
  }
  if (Array.isArray(step["expectAbsentFields"])) {
    for (const forbidden of step["expectAbsentFields"] as readonly string[]) {
      assert.equal(
        getPathValue(body, forbidden),
        undefined,
        `${label} Leakage detected: field '${forbidden}' must be absent from response`
      );
    }
  }
  if (Array.isArray(step["expectActions"])) {
    assert.deepEqual(
      body[affordanceField],
      step["expectActions"],
      `${label} HATEOAS _actions mismatch`
    );
  }
  if (step["capture"] && typeof step["capture"] === "object") {
    for (const [varName, spec] of Object.entries(step["capture"] as JsonObj)) {
      if (typeof spec === "string") {
        if (isFormulaString(spec)) {
          captured[varName] = evalJsonLogic(desugarJsonLogicInput(spec, `${label}.capture.${varName}`), body);
        } else {
          captured[varName] = spec === "$root" || spec === "" ? body : getPathValue(body, spec);
        }
      } else if (spec && typeof spec === "object" && (spec as JsonObj)["expr"] !== undefined) {
        captured[varName] = evalJsonLogic(
          desugarJsonLogicInput((spec as JsonObj)["expr"], `${label}.capture.${varName}.expr`),
          body
        );
      }
    }
  }
}

function assertJsonLogicPredicates(
  predicatesRaw: unknown,
  contextObj: JsonObj,
  label: string
): void {
  const list = Array.isArray(predicatesRaw) ? predicatesRaw : [predicatesRaw];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const hasWrapper =
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      Object.prototype.hasOwnProperty.call(entry, "expr");
    const expr = desugarJsonLogicInput(
      hasWrapper ? (entry as JsonObj)["expr"] : entry,
      `${label}.expectWhere[${i}]`
    );
    const desc =
      hasWrapper && typeof (entry as JsonObj)["label"] === "string"
        ? ` (${String((entry as JsonObj)["label"])})`
        : "";
    const outcome = evalJsonLogic(expr, contextObj);
    assert.equal(
      isTruthy(outcome),
      true,
      `${label} expectWhere predicate #${i + 1}${desc} evaluated to falsy (${JSON.stringify(outcome)}) for expr ${JSON.stringify(expr)}`
    );
  }
}

async function executeAssertWormLockedStep(
  spec: JsonObj,
  target: VerificationRunnerTarget,
  label: string
): Promise<void> {
  if (!target.deleteBlob) {
    throw new Error(`${label} assertWormLocked requires deleteBlob capability on runner target`);
  }
  const blobId = String(spec["blobId"] ?? "");
  if (!blobId) {
    throw new Error(`${label} assertWormLocked requires a non-empty blobId`);
  }
  await assert.rejects(
    async () => await target.deleteBlob!(blobId),
    /WORM/i,
    `${label} Expected WORM lock rejection when attempting to delete blob '${blobId}'`
  );
}

async function executeExpectOutboxStep(
  spec: JsonObj,
  target: VerificationRunnerTarget,
  label: string
): Promise<void> {
  if (!target.readOutbox) {
    throw new Error(`${label} expectOutbox requires readOutbox capability on runner target`);
  }
  const rows = await target.readOutbox();
  const eventName = typeof spec["eventName"] === "string" ? spec["eventName"] : undefined;
  const aggregateId = typeof spec["aggregateId"] === "string" ? spec["aggregateId"] : undefined;

  const matching = rows.filter(
    (r) =>
      (eventName === undefined || r.eventName === eventName) &&
      (aggregateId === undefined || r.aggregateId === aggregateId)
  );

  if (typeof spec["expectCount"] === "number") {
    assert.equal(
      matching.length,
      spec["expectCount"],
      `${label} Expected ${spec["expectCount"]} matching outbox event(s), found ${matching.length}`
    );
    if (spec["expectCount"] === 0) return;
  }

  const latest = matching.at(-1);
  assert.ok(
    latest,
    `${label} Expected outbox event${eventName ? ` '${eventName}'` : ""}, but none found among ${rows.length} row(s)`
  );

  if (Array.isArray(spec["expectPayloadKeys"])) {
    const expectedSorted = [...(spec["expectPayloadKeys"] as readonly string[])].map(String).sort();
    const actualSorted = Object.keys(latest.payload).sort();
    assert.deepEqual(
      actualSorted,
      expectedSorted,
      `${label} Outbox payload keys mismatch`
    );
  }

  if (spec["expectPayload"] && typeof spec["expectPayload"] === "object") {
    for (const [k, expectedVal] of Object.entries(spec["expectPayload"] as JsonObj)) {
      const actualVal = getPathValue(latest.payload, k);
      assert.equal(
        deepEqual(actualVal, expectedVal),
        true,
        `${label} Outbox payload mismatch at '${k}': expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(actualVal)}`
      );
    }
  }

  if (spec["expectWhere"] !== undefined) {
    assertJsonLogicPredicates(spec["expectWhere"], latest.payload, label);
  }
}

async function executeSemanticUiMcpStep(
  step: JsonObj,
  actor: VerificationActorSpec | undefined,
  target: VerificationRunnerTarget,
  captured: Record<string, unknown>,
  label: string
): Promise<void> {
  const mcp = target.mcpAdapter;
  if (!mcp) {
    throw new Error(`${label} Semantic UI step requires mcpAdapter in VerificationRunnerTarget`);
  }
  if (actor && target.setActiveFrontendActor) {
    target.setActiveFrontendActor(actor);
  }

  let latestSurface: McpAgentSnapshot | undefined;

  const callMcpTool = async (name: string, args: JsonObj): Promise<JsonObj> => {
    const rpcResp = await mcp.handleJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args }
    });
    const result = (rpcResp?.result as JsonObj | undefined) ?? {};
    const structured = (result["structuredContent"] as JsonObj | undefined) ?? {};
    if (structured["surface"]) {
      latestSurface = structured["surface"] as unknown as McpAgentSnapshot;
    }
    return structured;
  };

  if (typeof step["setLocale"] === "string") {
    await callMcpTool("usm_set_locale", { locale: step["setLocale"] });
  }
  if (typeof step["navigate"] === "string") {
    await callMcpTool("usm_navigate", { url: step["navigate"] });
  }
  const rawPatchForm = step["patchForm"] ?? step["patchFields"];
  if (rawPatchForm && typeof rawPatchForm === "object") {
    const pf = rawPatchForm as JsonObj;
    const patchOut = await callMcpTool("usm_patch_fields", {
      model: pf["model"],
      fields: pf["fields"]
    });
    if (step["expectPatchOk"] !== undefined) {
      assert.equal(
        Boolean(patchOut["patchedOk"]),
        Boolean(step["expectPatchOk"]),
        `${label} Expected patchedOk=${String(step["expectPatchOk"])}, got ${JSON.stringify(patchOut)}`
      );
    }
  }
  let triggerOutcome: JsonObj | undefined;
  if (typeof step["triggerIntent"] === "string") {
    triggerOutcome = await callMcpTool("usm_trigger_intent", {
      intent: step["triggerIntent"],
      ...(step["payload"] ? { payload: step["payload"] } : {})
    });
    if (step["expectIntentOk"] !== undefined) {
      assert.equal(
        Boolean(triggerOutcome["intentOk"]),
        Boolean(step["expectIntentOk"]),
        `${label} Expected intentOk=${String(step["expectIntentOk"])}, got ${JSON.stringify(triggerOutcome)}`
      );
    }
  }

  if (!latestSurface) {
    const inspected = await callMcpTool("usm_inspect_surface", {});
    latestSurface = inspected as unknown as McpAgentSnapshot;
  }

  if (step["expectWhere"] !== undefined) {
    assertJsonLogicPredicates(step["expectWhere"], latestSurface as unknown as JsonObj, label);
  }

  if (typeof step["expectLocale"] === "string") {
    assert.equal(
      latestSurface.locale,
      step["expectLocale"],
      `${label} Expected UI locale '${step["expectLocale"]}', got '${latestSurface.locale}'`
    );
  }
  if (typeof step["expectUiState"] === "string") {
    assert.equal(
      latestSurface.state,
      step["expectUiState"],
      `${label} Expected UI state '${step["expectUiState"]}', got '${latestSurface.state}'`
    );
  }
  if (Array.isArray(step["expectActiveDialogs"])) {
    assert.deepEqual(
      latestSurface.activeDialogs,
      step["expectActiveDialogs"],
      `${label} Active dialogs mismatch`
    );
  }
  if (step["expectIntentEnabled"] && typeof step["expectIntentEnabled"] === "object") {
    const enabledSet = new Set(latestSurface.enabledIntents.map((i) => i.intent));
    for (const [intentName, shouldBeEnabled] of Object.entries(step["expectIntentEnabled"] as JsonObj)) {
      assert.equal(
        enabledSet.has(intentName),
        Boolean(shouldBeEnabled),
        `${label} Expected intent '${intentName}' enabled=${String(shouldBeEnabled)}, actual=${String(enabledSet.has(intentName))}`
      );
    }
  }
  if (step["expectFieldState"] && typeof step["expectFieldState"] === "object") {
    const fs = step["expectFieldState"] as JsonObj;
    const form = latestSurface.forms.find((f) => f.model === fs["model"]);
    const field = form?.fields.find((fl) => fl.name === fs["field"]);
    if (fs["visible"] === false) {
      assert.equal(field, undefined, `${label} Expected field '${String(fs["field"])}' to be hidden`);
    } else {
      assert.ok(field, `${label} Expected field '${String(fs["model"])}.${String(fs["field"])}' to be visible`);
      if (typeof fs["required"] === "boolean") {
        assert.equal(field.required, fs["required"], `${label} Field required mismatch`);
      }
      if (typeof fs["valid"] === "boolean") {
        assert.equal(field.valid, fs["valid"], `${label} Field valid mismatch`);
      }
    }
  }
  if (typeof step["expectCollectionCount"] === "number") {
    assert.equal(
      latestSurface.collections[0]?.totalCount,
      step["expectCollectionCount"],
      `${label} Collection totalCount mismatch`
    );
  }
  if (typeof step["expectNotification"] === "string") {
    assert.equal(
      latestSurface.notifications.at(-1)?.key,
      step["expectNotification"],
      `${label} Expected toast notification '${step["expectNotification"]}'`
    );
  }
  if (step["captureFromCollectionRow0"] && typeof step["captureFromCollectionRow0"] === "object") {
    const row0 = latestSurface.collections[0]?.rows[0] ?? {};
    for (const [varName, fieldKey] of Object.entries(step["captureFromCollectionRow0"] as JsonObj)) {
      captured[varName] = row0[String(fieldKey)];
    }
  }
}

function interpolateCaptured(
  value: unknown,
  captured: Readonly<Record<string, unknown>>,
  baseDir?: string
): unknown {
  if (typeof value === "string") {
    if (value === "$captured") {
      return captured;
    }
    const exactMatch = /^\$captured\.([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*)$/.exec(value);
    if (exactMatch) {
      return getPathValue(captured, exactMatch[1]!);
    }
    return value.replace(
      /\$captured\.([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*)/g,
      (_, dottedKey: string) => String(getPathValue(captured, dottedKey) ?? "")
    );
  }
  if (Array.isArray(value)) {
    return value.map((v) => interpolateCaptured(v, captured, baseDir));
  }
  if (value && typeof value === "object") {
    const rawObj = value as JsonObj;
    const keys = Object.keys(rawObj);
    if (keys.length === 1 && keys[0] === "$expr") {
      const interpolatedAst = desugarJsonLogicInput(
        interpolateCaptured(rawObj["$expr"], captured, baseDir)
      );
      return evalJsonLogic(interpolatedAst, captured);
    }
    if (keys.length === 1 && keys[0] === "$base64FromFile") {
      const relPath = String(interpolateCaptured(rawObj["$base64FromFile"], captured, baseDir) ?? "");
      const absPath = resolve(baseDir ?? process.cwd(), relPath);
      return readFileSync(absPath).toString("base64");
    }
    const out: JsonObj = {};
    for (const [k, v] of Object.entries(rawObj)) {
      out[k] = interpolateCaptured(v, captured, baseDir);
    }
    return out;
  }
  return value;
}

export type { PrincipalContext };
