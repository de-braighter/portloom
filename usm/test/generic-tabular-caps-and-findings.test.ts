import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  DeterministicContextAdapter,
  ImmediateUnitOfWorkAdapter,
  InMemoryStateStoreAdapter,
  MapExtensionAdapter,
  RecordingEffectAdapter,
  SkeletonMachine,
  compileFromMemory,
  evalJsonLogic,
  type JsonObj
} from "../src/index.js";

describe("USM Generic Tabular, Cap-Cascade, Findings & Multi-Record Context Primitives", () => {
  it("evaluates let, obj, filter, map, flatMap, distinct, groupBy, sortBy, fromEntries, setKey, omitKey and deterministicSample purely", () => {
    const scope = {
      entries: [
        { id: "e1", category: "counselling", provider: "AB", date: "2025-03-10", hours: 6, clientRef: "C-1" },
        { id: "e2", category: "counselling", provider: "AB", date: "2025-03-10", hours: 5, clientRef: "C-2" },
        { id: "e3", category: "counselling", provider: "CD", date: "2025-03-11", hours: 3, clientRef: "C-1" }
      ],
      clients: [
        { ref: "C-1", eligibility: "IV", evidence: "confirmed" },
        { ref: "C-2", eligibility: "AHV", evidence: "pending" }
      ]
    };

    const result = evalJsonLogic(
      {
        let: [
          {
            clientMap: {
              fromEntries: [{ var: "clients" }, { var: "item.ref" }, { var: "item" }]
            },
            uniqueClients: {
              distinct: [{ var: "entries" }, { var: "item.clientRef" }]
            },
            dailyByProvider: {
              groupBy: [
                { var: "entries" },
                { cat: [{ var: "item.provider" }, "|", { var: "item.date" }] },
                {
                  obj: {
                    key: { var: "groupKey" },
                    totalHours: { sum: [{ var: "items" }, "hours"] }
                  }
                }
              ]
            },
            overloaded: {
              filter: [{ var: "dailyByProvider" }, { ">": [{ var: "item.totalHours" }, 10] }]
            }
          },
          {
            obj: {
              uniqueClientCount: { len: { var: "uniqueClients" } },
              c2Eligibility: { get: [{ get: [{ var: "clientMap" }, "C-2"] }, "eligibility"] },
              overloadedKeys: { map: [{ var: "overloaded" }, { var: "item.key" }] },
              sampledA: { deterministicSample: [{ map: [{ var: "entries" }, { var: "item.id" }] }, 2, "audit-seed-1"] },
              sampledB: { deterministicSample: [{ map: [{ var: "entries" }, { var: "item.id" }] }, 2, "audit-seed-1"] }
            }
          }
        ]
      },
      scope
    ) as Record<string, unknown>;

    assert.equal(result["uniqueClientCount"], 2);
    assert.equal(result["c2Eligibility"], "AHV");
    assert.deepEqual(result["overloadedKeys"], ["AB|2025-03-10"]);
    assert.deepEqual(result["sampledA"], result["sampledB"]);
    assert.equal((result["sampledA"] as unknown[]).length, 2);

    const map1 = evalJsonLogic(
      { setKey: [{ obj: {} }, "RULE/sub.1", { obj: { text: "ok", basis: "b1" } }] },
      {}
    ) as Record<string, unknown>;
    assert.deepEqual(evalJsonLogic({ get: [{ var: "map1" }, "RULE/sub.1"] }, { map1 }), {
      text: "ok",
      basis: "b1"
    });
    assert.deepEqual(evalJsonLogic({ omitKey: [{ var: "map1" }, "RULE/sub.1"] }, { map1 }), {});
  });

  it("evaluates multi-stage proportional ordered cap cascades (subCaps -> sliceCaps -> totalCap)", () => {
    const settlement = evalJsonLogic(
      {
        applyCaps: {
          lines: { var: "lines" },
          subCaps: { var: "subCaps" },
          sliceCaps: { var: "sliceCaps" },
          totalCap: { var: "totalCap" }
        }
      },
      {
        lines: [
          { id: "counselling", category: "counselling", group: "A", amount: 90000, amountAHV: 50000 },
          { id: "public_rel", category: "public_rel", group: "B", amount: 20000, amountAHV: 0 },
          { id: "media", category: "media", group: "C", amount: 15000, amountAHV: 0 }
        ],
        subCaps: [
          { rule: "SUB_CAP", label: "Public Relations 5%", matchIds: ["public_rel"], max: 10000 },
          { rule: "SUB_CAP", label: "Group B+C max 20k", matchIds: ["public_rel", "media"], max: 20000 }
        ],
        sliceCaps: [{ rule: "AHV_CAP", label: "AHV max 40k", sliceField: "amountAHV", max: 40000 }],
        totalCap: { rule: "CAP", label: "Total max 95k", max: 95000 }
      }
    ) as {
      gross: number;
      net: number;
      reductions: { rule: string; amount: number }[];
      lines: { category: string; payable: number }[];
      utilisation: number;
    };

    assert.equal(settlement.gross, 125000);
    assert.equal(settlement.net, 95000);
    assert.equal(settlement.utilisation, 1);
    assert.deepEqual(
      settlement.reductions.map((r) => ({ rule: r.rule, amount: Math.round(r.amount) })),
      [
        { rule: "SUB_CAP", amount: 10000 },
        { rule: "SUB_CAP", amount: 5000 },
        { rule: "AHV_CAP", amount: 10000 },
        { rule: "CAP", amount: 5000 }
      ]
    );
  });

  it("evaluates rulebook-filtered findings, bundles entry tasks, and tracks basis-bound justification state", () => {
    const scope = {
      year: 2025,
      activeRules: ["R-YEAR", "P-OVERLOAD"],
      entries: [
        { id: "e1", date: "2024-12-31", hours: 2 },
        { id: "e2", date: "2024-11-15", hours: 3 },
        { id: "e3", date: "2025-02-01", hours: 14 }
      ],
      justifications: {
        "P-OVERLOAD": {
          text: "Mehrtageseinsatz genehmigt",
          basis: "14 Std. erfasst.",
          actor: "anna",
          time: "2025-03-01T10:00:00Z"
        }
      }
    };

    const findings = evalJsonLogic(
      {
        evalFindings: {
          activeRuleIds: { var: "activeRules" },
          organisationId: "zh",
          rules: [
            {
              id: "P-OVERLOAD",
              severity: "warning",
              level: "entry",
              title: "Viele Stunden",
              source: "Plausibilität",
              remedy: "Prüfen oder begründen",
              forEach: { var: "entries" },
              when: { ">": [{ var: "item.hours" }, 10] },
              entryId: { var: "item.id" },
              text: { cat: [{ var: "item.hours" }, " Std. erfasst."] }
            },
            {
              id: "R-YEAR",
              severity: "error",
              level: "entry",
              title: "Falsches Jahr",
              source: "Regulativ",
              remedy: "Datum korrigieren",
              forEach: { var: "entries" },
              when: { "!": { startsWith: [{ var: "item.date" }, "2025-"] } },
              entryId: { var: "item.id" },
              text: "Ausserhalb Berichtsjahr."
            },
            {
              id: "R-INACTIVE",
              severity: "error",
              title: "Inaktiv",
              when: true,
              text: "Sollte gefiltert werden"
            }
          ]
        }
      },
      scope
    ) as Record<string, unknown>[];

    assert.equal(findings.length, 3);
    assert.equal(findings[0]?.["rule"], "R-YEAR");

    const tasks = evalJsonLogic(
      {
        bundleFindingsToTasks: [{ var: "findings" }, { var: "justifications" }, "zh", "Einträge: "]
      },
      { ...scope, findings }
    ) as Record<string, unknown>[];

    assert.equal(tasks.length, 2);
    assert.equal(tasks[0]?.["key"], "R-YEAR");
    assert.deepEqual(tasks[0]?.["entryIds"], ["e1", "e2"]);
    assert.equal(tasks[0]?.["text"], "2 Einträge: Ausserhalb Berichtsjahr.");
    assert.equal(tasks[0]?.["state"], "open");
    assert.equal(tasks[1]?.["key"], "P-OVERLOAD");
    assert.equal(tasks[1]?.["state"], "justified");

    const updatedFindings = [{ ...findings[2], text: "16 Std. erfasst." }];
    const tasksAfterChange = evalJsonLogic(
      {
        bundleFindingsToTasks: [{ var: "updatedFindings" }, { var: "justifications" }, "zh"]
      },
      { ...scope, updatedFindings }
    ) as Record<string, unknown>[];
    assert.equal(tasksAfterChange[0]?.["state"], "outdated");
  });

  it("loads sibling aggregate collections via loadContext many: true + where and snapshots consolidated context", async () => {
    const openapiYaml = `
openapi: "3.1.0"
info:
  title: ConsolidationTestApi
  version: "1.0.0"
paths:
  /reports:
    post:
      operationId: createReport
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/CreateReportCmd"
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Report"
  /reports/{id}/approve:
    post:
      operationId: approveReport
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string }
      responses:
        "200":
          description: Approved
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Report"
  /periods:
    post:
      operationId: createPeriod
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/CreatePeriodCmd"
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Period"
  /periods/{id}/consolidate:
    post:
      operationId: consolidatePeriod
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string }
      responses:
        "200":
          description: Consolidated
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Period"
components:
  schemas:
    CreateReportCmd:
      type: object
      required: [id, contractId, year, amount]
      properties:
        id: { type: string }
        contractId: { type: string }
        year: { type: integer }
        amount: { type: number }
    Report:
      type: object
      required: [id, contractId, year, status, amount]
      properties:
        id: { type: string }
        contractId: { type: string }
        year: { type: integer }
        status: { type: string }
        amount: { type: number }
    CreatePeriodCmd:
      type: object
      required: [id, contractId, year]
      properties:
        id: { type: string }
        contractId: { type: string }
        year: { type: integer }
    Period:
      type: object
      required: [id, contractId, year, status]
      properties:
        id: { type: string }
        contractId: { type: string }
        year: { type: integer }
        status: { type: string }
        totalAmount: { type: number, readOnly: true }
        allApproved: { type: boolean, readOnly: true }
        reportsSnapshot:
          type: array
          readOnly: true
          items:
            $ref: "#/components/schemas/Report"
`;

    const backendYaml = `
usmVersion: "1.0"
kind: BackendModule
module: consolidation-test
contracts:
  api:
    openapi: "./api.openapi.yaml"
domain:
  aggregates:
    Report:
      schema:
        $fromSchema: "api#/components/schemas/Report"
      commands:
        CreateReport:
          $fromOperation: "api.createReport"
        ApproveReport:
          $fromOperation: "api.approveReport"
      stateMachine:
        stateField: status
        initial: draft
        createCommand:
          command: CreateReport
        states:
          draft:
            on:
              APPROVE:
                command: ApproveReport
                target: approved
          approved:
            final: true
    Period:
      schema:
        $fromSchema: "api#/components/schemas/Period"
      loadContext:
        reports:
          model: Report
          idFrom: entity.contractId
          keyField: contractId
          many: true
          where:
            year: entity.year
      commands:
        CreatePeriod:
          $fromOperation: "api.createPeriod"
        ConsolidatePeriod:
          $fromOperation: "api.consolidatePeriod"
      stateMachine:
        stateField: status
        initial: open
        createCommand:
          command: CreatePeriod
        states:
          open:
            on:
              CONSOLIDATE:
                command: ConsolidatePeriod
                target: handed_in
                guard: allReportsApproved
                captureSnapshot:
                  reportsSnapshot: context.reports
          handed_in:
            final: true
            frozenFields: [reportsSnapshot]
rules:
  guards:
    allReportsApproved:
      and:
        - { ">": [{ len: { var: context.reports } }, 0] }
        - { all: [{ var: context.reports }, { "===": [{ var: item.status }, "approved"] }] }
  derivations:
    Period.totalAmount:
      sum: [{ var: context.reports }, "amount"]
    Period.allApproved:
      and:
        - { ">": [{ len: { var: context.reports } }, 0] }
        - { all: [{ var: context.reports }, { "===": [{ var: item.status }, "approved"] }] }
inbound:
  openapiBindings:
    api.createReport:
      aggregate: Report
      kind: create
    api.approveReport:
      aggregate: Report
      kind: transition
      transitionIntent: APPROVE
    api.createPeriod:
      aggregate: Period
      kind: create
    api.consolidatePeriod:
      aggregate: Period
      kind: transition
      transitionIntent: CONSOLIDATE
outbound:
  persistence:
    Report:
      table: reports
      idStrategy: assigned
    Period:
      table: periods
      idStrategy: assigned
`;

    const backendSkeleton = compileFromMemory({
      moduleDoc: parseYaml(backendYaml) as JsonObj,
      contracts: { "./api.openapi.yaml": parseYaml(openapiYaml) as JsonObj }
    });

    const store = new InMemoryStateStoreAdapter(backendSkeleton);
    const uow = new ImmediateUnitOfWorkAdapter();
    const effects = new RecordingEffectAdapter();
    const context = new DeterministicContextAdapter({
      principal: {
        subject: "kls-lead",
        tenantId: "kls",
        roles: ["umbrella"],
        claims: {}
      }
    });
    const extensions = new MapExtensionAdapter();
    const machine = new SkeletonMachine(backendSkeleton, { store, uow, effects, context, extensions });

    await machine.dispatch({
      bindingId: "api.createReport",
      payload: { id: "r-zh-2025", contractId: "kls-2024-2027", year: 2025, amount: 120000 }
    });
    await machine.dispatch({
      bindingId: "api.createReport",
      payload: { id: "r-be-2025", contractId: "kls-2024-2027", year: 2025, amount: 80000 }
    });
    await machine.dispatch({
      bindingId: "api.createReport",
      payload: { id: "r-zh-2024", contractId: "kls-2024-2027", year: 2024, amount: 999999 }
    });

    const createdPeriod = await machine.dispatch({
      bindingId: "api.createPeriod",
      payload: { id: "p-2025", contractId: "kls-2024-2027", year: 2025 }
    });
    assert.equal(createdPeriod.ok, true);
    if (!createdPeriod.ok) return;
    assert.equal(createdPeriod.data["totalAmount"], 200000);
    assert.equal(createdPeriod.data["allApproved"], false);

    const blocked = await machine.dispatch({
      bindingId: "api.consolidatePeriod",
      targetId: "p-2025",
      payload: {}
    });
    assert.equal(blocked.ok, false);

    await machine.dispatch({ bindingId: "api.approveReport", targetId: "r-zh-2025", payload: {} });
    await machine.dispatch({ bindingId: "api.approveReport", targetId: "r-be-2025", payload: {} });

    const handedIn = await machine.dispatch({
      bindingId: "api.consolidatePeriod",
      targetId: "p-2025",
      payload: {}
    });
    assert.equal(handedIn.ok, true);
    if (!handedIn.ok) return;
    assert.equal(handedIn.state, "handed_in");
    assert.equal(handedIn.data["totalAmount"], 200000);
    assert.equal(handedIn.data["allApproved"], true);
    assert.equal((handedIn.data["reportsSnapshot"] as unknown[]).length, 2);
  });

  it("evaluates reduce, parseCsv (with BOM, RFC-4180 quotes & allowedColumns PII stripping), toNum, padStart and hashKey", () => {
    const csvWithPii = [
      "\uFEFFDatum;Klient;Name_Geheim;Minuten;Kanton",
      '14.4.2025;K-100;"Müller, Hans";75;ZH',
      "15.04.2025;K-101;Muster Anna;30,0;BE"
    ].join("\r\n");

    const parsed = evalJsonLogic(
      {
        parseCsv: [
          { var: "csv" },
          {
            obj: {
              separator: ";",
              allowedColumns: ["Datum", "Klient", "Minuten", "Kanton"]
            }
          }
        ]
      },
      { csv: csvWithPii }
    ) as { line: number; cells: Record<string, string> }[];

    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.line, 2);
    assert.equal(parsed[0]?.cells["Klient"], "K-100");
    // Unlisted PII column 'Name_Geheim' is dropped at the parser boundary!
    assert.equal(Object.hasOwn(parsed[0]!.cells, "Name_Geheim"), false);

    assert.equal(evalJsonLogic({ toNum: ["1,25"] }, {}), 1.25);
    assert.equal(evalJsonLogic({ toNum: ["abc", null] }, {}), null);
    assert.equal(evalJsonLogic({ padStart: ["4", 2, "0"] }, {}), "04");

    const h1 = evalJsonLogic({ hashKey: [{ obj: { b: 2, a: 1 } }] }, {});
    const h2 = evalJsonLogic({ hashKey: [{ obj: { a: 1, b: 2 } }] }, {});
    assert.equal(h1, h2);
    assert.equal(String(h1).length, 16);

    const folded = evalJsonLogic(
      {
        reduce: [
          { var: "steps" },
          { setKey: [{ var: "acc" }, { var: "item.k" }, { var: "item.v" }] },
          { obj: {} }
        ]
      },
      { steps: [{ k: "a", v: 10 }, { k: "b", v: 20 }, { k: "a", v: 99 }] }
    );
    assert.deepEqual(folded, { a: 99, b: 20 });
  });
});
