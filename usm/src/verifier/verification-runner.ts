import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { McpAgentSnapshot, UsmMcpAgentAdapter } from "../adapters/frontend/mcp-agent-adapter.js";
import { deepEqual } from "../kernel/delta-projector.js";
import { getPathValue } from "../kernel/json-logic.js";
import type { PrincipalContext } from "../kernel/ports.js";
import type { HttpCallPlan, JsonObj } from "../kernel/skeleton-types.js";
import { parseOpenApiContract, toHttpCallPlan } from "../linker/schema-folder.js";

export interface VerificationActorSpec {
  readonly subject: string;
  readonly roles: readonly string[];
  readonly tenantId?: string;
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

  return runVerificationSuite(suiteDoc, contracts, target);
}

export async function runVerificationSuite(
  suiteDoc: JsonObj,
  contractDocs: Readonly<Record<string, JsonObj>>,
  target: VerificationRunnerTarget
): Promise<VerificationSuiteReport> {
  if (suiteDoc["usmVersion"] !== "1.0" || suiteDoc["kind"] !== "VerificationSuite") {
    throw new Error("Expected usmVersion='1.0' and kind='VerificationSuite'");
  }
  const suiteName = String(suiteDoc["suite"] ?? "unnamed-suite");

  const callPlans: Record<string, HttpCallPlan> = {};
  const rawContracts = (suiteDoc["contracts"] as JsonObj | undefined) ?? {};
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
    const aObj = aVal as JsonObj;
    actors[actorId] = {
      subject: String(aObj["subject"] ?? actorId),
      roles: Array.isArray(aObj["roles"]) ? (aObj["roles"] as readonly string[]) : [],
      tenantId: typeof aObj["tenantId"] === "string" ? aObj["tenantId"] : undefined
    };
  }

  const rawScenarios = (suiteDoc["scenarios"] as readonly JsonObj[] | undefined) ?? [];
  const reports: VerificationScenarioReport[] = [];

  for (const scenario of rawScenarios) {
    const scenarioName = String(scenario["name"] ?? "scenario");
    const steps = (scenario["steps"] as readonly JsonObj[] | undefined) ?? [];
    const captured: Record<string, unknown> = {};

    for (let idx = 0; idx < steps.length; idx++) {
      const rawStep = steps[idx]!;
      const step = interpolateCaptured(rawStep, captured) as JsonObj;
      const stepLabel = `[${suiteName} / ${scenarioName} / step #${idx + 1}]`;

      const actorName = typeof step["actor"] === "string" ? step["actor"] : undefined;
      const actor = actorName ? actors[actorName] : undefined;
      if (actorName && !actor) {
        throw new Error(`${stepLabel} Unknown actor '${actorName}'`);
      }

      if (typeof step["callOperation"] === "string") {
        await executeApiStep(step, actor, callPlans, target, captured, stepLabel);
      } else {
        await executeSemanticUiMcpStep(step, actor, target, captured, stepLabel);
      }
    }

    reports.push({
      name: scenarioName,
      stepsExecuted: steps.length,
      captured
    });
  }

  return { suite: suiteName, scenarios: reports };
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
    Accept: "application/json, application/problem+json",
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
  const text = await res.text();
  const body = text ? (JSON.parse(text) as JsonObj) : {};

  if (typeof step["expectStatus"] === "number") {
    assert.equal(
      res.status,
      step["expectStatus"],
      `${label} Expected HTTP ${step["expectStatus"]}, got ${res.status}: ${text}`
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
      body[plan.affordanceField],
      step["expectActions"],
      `${label} HATEOAS _actions mismatch`
    );
  }
  if (step["capture"] && typeof step["capture"] === "object") {
    for (const [varName, jsonPath] of Object.entries(step["capture"] as JsonObj)) {
      captured[varName] = getPathValue(body, String(jsonPath));
    }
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

  if (typeof step["navigate"] === "string") {
    await callMcpTool("usm_navigate", { url: step["navigate"] });
  }
  if (step["patchForm"] && typeof step["patchForm"] === "object") {
    const pf = step["patchForm"] as JsonObj;
    await callMcpTool("usm_patch_fields", {
      model: pf["model"],
      fields: pf["fields"]
    });
  }
  if (typeof step["triggerIntent"] === "string") {
    await callMcpTool("usm_trigger_intent", {
      intent: step["triggerIntent"],
      ...(step["payload"] ? { payload: step["payload"] } : {})
    });
  }

  if (!latestSurface) {
    const inspected = await callMcpTool("usm_inspect_surface", {});
    latestSurface = inspected as unknown as McpAgentSnapshot;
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

function interpolateCaptured(value: unknown, captured: Readonly<Record<string, unknown>>): unknown {
  if (typeof value === "string") {
    if (value.startsWith("$captured.")) {
      const key = value.slice("$captured.".length);
      return captured[key];
    }
    return value.replace(/\$captured\.([a-zA-Z0-9_]+)/g, (_, key: string) =>
      String(captured[key] ?? "")
    );
  }
  if (Array.isArray(value)) {
    return value.map((v) => interpolateCaptured(v, captured));
  }
  if (value && typeof value === "object") {
    const out: JsonObj = {};
    for (const [k, v] of Object.entries(value as JsonObj)) {
      out[k] = interpolateCaptured(v, captured);
    }
    return out;
  }
  return value;
}

export type { PrincipalContext };
