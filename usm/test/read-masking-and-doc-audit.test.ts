import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  BackendDocumentEffectAdapter,
  GenericOpenApiHttpAdapter,
  GenericOpenApiKafkaConsumerAdapter,
  GenericSqliteJsonStoreAdapter,
  InMemoryBlobClaimCheckAdapter,
  InMemoryKafkaBroker,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  SkeletonMachine,
  SqliteBackendLifecycleEffectAdapter,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  compileBackendModule,
  computeCanonicalDocumentSha256,
  generateSchemaDdl,
  parseOpenApiContract,
  verifySeedManifestFile
} from "../src/index.js";

describe("USM ReadPolicy maskExpr, createCommand.guard, and documentBindings.onDownload", () => {
  const OPENAPI_YAML = `
openapi: "3.1.0"
info:
  title: Privacy & Disclosure Test API
  version: "1.0.0"
components:
  schemas:
    BlobRef:
      type: object
      required: [blobId, filename, mimeType, sizeBytes, sha256]
      properties:
        blobId: { type: string }
        filename: { type: string }
        mimeType: { type: string }
        sizeBytes: { type: integer }
        sha256: { type: string }
        scanStatus: { type: string }
        wormLocked: { type: boolean }
    PartnerItem:
      type: object
      required: [id, publicCap]
      properties:
        id: { type: string }
        publicCap: { type: number }
        privateReserve: { type: number }
    FrameworkContract:
      type: object
      required: [id, partners]
      properties:
        id: { type: string }
        partners:
          type: array
          items: { $ref: "#/components/schemas/PartnerItem" }
    Dossier:
      type: object
      required: [id, orgId, status]
      properties:
        id: { type: string }
        orgId: { type: string }
        status: { type: string }
        attachment: { $ref: "#/components/schemas/BlobRef" }
    EnvSettings:
      type: object
      required: [id, mode, status]
      properties:
        id: { type: string }
        mode: { type: string, enum: [standard, practice] }
        status: { type: string }
    DisclosureEntry:
      type: object
      required: [id, action, targetId, blobId, filename, actorId, status]
      properties:
        id: { type: string }
        envId: { type: string }
        action: { type: string }
        targetId: { type: string }
        orgId: { type: string }
        blobId: { type: string }
        filename: { type: string }
        actorId: { type: string }
        disclosedAt: { type: string }
        status: { type: string }
paths:
  /api/contracts/{id}:
    get:
      operationId: getContract
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { $ref: "#/components/schemas/FrameworkContract" }
  /api/dossiers:
    post:
      operationId: createDossier
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [id, orgId, attachment]
              properties:
                id: { type: string }
                orgId: { type: string }
                attachment: { $ref: "#/components/schemas/BlobRef" }
      responses:
        "201":
          description: created
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Dossier" }
  /api/dossiers/{id}:
    get:
      operationId: getDossier
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Dossier" }
  /api/blobs:
    post:
      operationId: uploadBlob
      responses:
        "201":
          description: uploaded
          content:
            application/json:
              schema: { $ref: "#/components/schemas/BlobRef" }
  /api/dossiers/{id}/blobs/{blobId}:
    get:
      operationId: downloadDossierBlob
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
        - { name: blobId, in: path, required: true, schema: { type: string } }
      responses:
        "200":
          description: binary
  /api/env:
    post:
      operationId: createEnv
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [id, mode]
              properties:
                id: { type: string }
                mode: { type: string, enum: [standard, practice] }
      responses:
        "201":
          description: created
          content:
            application/json:
              schema: { $ref: "#/components/schemas/EnvSettings" }
  /api/disclosures:
    post:
      operationId: recordDisclosure
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [action, targetId, blobId, filename, actorId]
              properties:
                envId: { type: string }
                action: { type: string }
                targetId: { type: string }
                orgId: { type: string }
                blobId: { type: string }
                filename: { type: string }
                actorId: { type: string }
      responses:
        "201":
          description: recorded
          content:
            application/json:
              schema: { $ref: "#/components/schemas/DisclosureEntry" }
    get:
      operationId: listDisclosures
      responses:
        "200":
          description: page
          content:
            application/json:
              schema:
                type: object
                required: [pageNumber, pageSize, totalCount, data]
                properties:
                  pageNumber: { type: integer }
                  pageSize: { type: integer }
                  totalCount: { type: integer }
                  data:
                    type: array
                    items: { $ref: "#/components/schemas/DisclosureEntry" }
`;

  const BACKEND_YAML = `
usmVersion: "1.0"
kind: BackendModule
module: privacy-disclosure-test
contracts:
  api:
    openapi: ./api.openapi.yaml
referenceModels:
  FrameworkContract:
    $fromSchema: api#/components/schemas/FrameworkContract
    kafkaReplica:
      topic: mdm.contracts.v1
      table: ref_contracts
      readinessGate: false
domain:
  aggregates:
    EnvSettings:
      schema:
        $fromSchema: api#/components/schemas/EnvSettings
      commands:
        CreateEnv: { $fromOperation: api.createEnv }
      stateMachine:
        stateField: status
        initial: active
        createCommand:
          command: CreateEnv
        states:
          active: {}
    Dossier:
      schema:
        $fromSchema: api#/components/schemas/Dossier
      commands:
        CreateDossier: { $fromOperation: api.createDossier }
      stateMachine:
        stateField: status
        initial: open
        createCommand:
          command: CreateDossier
        states:
          open: {}
    DisclosureEntry:
      schema:
        $fromSchema: api#/components/schemas/DisclosureEntry
      commands:
        RecordDisclosure: { $fromOperation: api.recordDisclosure }
      stateMachine:
        stateField: status
        initial: recorded
        createCommand:
          command: RecordDisclosure
          loadContext:
            env:
              model: EnvSettings
              idFrom: command.envId
              required: false
          guard: isNotPracticeEnv
          computed:
            disclosedAt: { var: "now" }
        states:
          recorded:
            final: true
rules:
  guards:
    isNotPracticeEnv:
      "!==": [{ var: "context.env.mode" }, "practice"]
  readPolicies:
    FrameworkContract.partners:
      visibleWhen:
        in: ["umbrella", { var: "principal.roles" }]
      maskExpr:
        map:
          - { var: "entity.partners" }
          - if:
              - "===": [{ get: [{ var: "item" }, "id"] }, { var: "principal.claims.orgId" }]
              - { var: "item" }
              - obj:
                  id: { get: [{ var: "item" }, "id"] }
                  publicCap: { get: [{ var: "item" }, "publicCap"] }
inbound:
  openapiBindings:
    api.getContract: { referenceModel: FrameworkContract, kind: read }
    api.createEnv: { aggregate: EnvSettings, kind: create }
    api.createDossier: { aggregate: Dossier, kind: create }
    api.getDossier: { aggregate: Dossier, kind: read }
    api.recordDisclosure: { aggregate: DisclosureEntry, kind: create }
    api.listDisclosures: { aggregate: DisclosureEntry, kind: search }
  documentBindings:
    api.uploadBlob:
      kind: upload
      allowedMimeTypes: ["application/pdf"]
    api.downloadDossierBlob:
      kind: download
      aggregate: Dossier
      targetIdParam: id
      blobIdParam: blobId
      onDownload:
        aggregate: DisclosureEntry
        kind: create
        requestDelta:
          constants:
            envId: default
            action: download_attachment
          rename:
            aggregateId: targetId
            entity.orgId: orgId
            blob.blobId: blobId
            blob.filename: filename
            principal.subject: actorId
outbound:
  persistence:
    EnvSettings:
      table: env_settings
      idStrategy: assigned
    Dossier:
      table: dossiers
      idStrategy: assigned
      jsonbColumns: [attachment]
    DisclosureEntry:
      table: disclosure_entries
      idStrategy: uuidv7
`;

  it("masks referenceModel sub-elements via maskExpr and records/suppresses document download disclosures", async () => {
    const parsedContract = parseOpenApiContract("api", parseYaml(OPENAPI_YAML));
    const skel = compileBackendModule(
      parseYaml(BACKEND_YAML),
      { api: parsedContract },
      {},
      "test-hash-mask-doc-audit"
    );
    const db = new DatabaseSync(":memory:");
    for (const ddl of generateSchemaDdl(skel)) {
      db.exec(ddl);
    }
    const store = new GenericSqliteJsonStoreAdapter(db, skel);
    const blobStore = new InMemoryBlobClaimCheckAdapter({ signingSecret: "test-signing-secret-2026" });
    const outbox = new TransactionalOutboxEffectAdapter(db);
    const docEffects = new BackendDocumentEffectAdapter(skel, blobStore);
    const lifecycleEffects = new SqliteBackendLifecycleEffectAdapter(
      db,
      outbox,
      undefined,
      docEffects
    );
    const ctx = new NodeBackendContextAdapter({
      subject: "umbrella@kls.ch",
      roles: ["umbrella"],
      claims: { orgId: "kls" }
    });
    const machine = new SkeletonMachine(skel, {
      store,
      uow: new SqliteUnitOfWorkAdapter(db),
      effects: lifecycleEffects,
      context: ctx,
      extensions: new MapExtensionAdapter()
    });

    const kafkaBroker = new InMemoryKafkaBroker(1);
    const consumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, ctx);
    await consumer.start(kafkaBroker);
    await kafkaBroker.sendBatch([
      {
        topic: "mdm.contracts.v1",
        key: "c-1",
        value: JSON.stringify({
          id: "c-1",
          partners: [
            { id: "org-a", publicCap: 1000, privateReserve: 250 },
            { id: "org-b", publicCap: 2000, privateReserve: 999 }
          ]
        }),
        headers: {}
      }
    ]);

    const http = new GenericOpenApiHttpAdapter(machine, ctx, { blobStore });
    const { baseUrl } = await http.listen(0);
    try {
      // 1. Umbrella sees all privateReserve figures
      const umbRes = await fetch(`${baseUrl}/api/contracts/c-1`, {
        headers: {
          "x-usm-subject": "umbrella@kls.ch",
          "x-usm-roles": "umbrella",
          "x-usm-claims": JSON.stringify({ orgId: "kls" })
        }
      });
      assert.equal(umbRes.status, 200);
      const umbContract = await umbRes.json();
      assert.equal(umbContract.partners[0].privateReserve, 250);
      assert.equal(umbContract.partners[1].privateReserve, 999);

      // 2. Subcontractor org-a sees its own privateReserve (250) but NOT org-b's privateReserve
      const subRes = await fetch(`${baseUrl}/api/contracts/c-1`, {
        headers: {
          "x-usm-subject": "lead@org-a.ch",
          "x-usm-roles": "subcontractor",
          "x-usm-claims": JSON.stringify({ orgId: "org-a" })
        }
      });
      assert.equal(subRes.status, 200);
      const subContract = await subRes.json();
      assert.equal(subContract.partners[0].privateReserve, 250);
      assert.equal(subContract.partners[1].publicCap, 2000);
      assert.equal("privateReserve" in subContract.partners[1], false);

      // 3. Upload & attach PDF, then download in standard mode -> creates DisclosureEntry with x-usm-filename
      const upRes = await fetch(`${baseUrl}/api/blobs`, {
        method: "POST",
        headers: {
          "content-type": "application/pdf",
          "x-usm-filename": "revision-2025.pdf",
          "x-usm-subject": "lead@org-a.ch",
          "x-usm-roles": "subcontractor"
        },
        body: "%PDF-1.4\ntest\n%%EOF\n"
      });
      assert.equal(upRes.status, 201);
      const blobRef = await upRes.json();
      assert.equal(blobRef.filename, "revision-2025.pdf");

      const createRes = await fetch(`${baseUrl}/api/dossiers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "dos-1", orgId: "org-a", attachment: blobRef })
      });
      assert.equal(createRes.status, 201);

      const dlRes1 = await fetch(`${baseUrl}/api/dossiers/dos-1/blobs/${blobRef.blobId}`, {
        headers: {
          "x-usm-subject": "reviewer@kls.ch",
          "x-usm-roles": "umbrella"
        }
      });
      assert.equal(dlRes1.status, 200);

      const logsRes1 = await fetch(`${baseUrl}/api/disclosures`);
      const logs1 = await logsRes1.json();
      assert.equal(logs1.totalCount, 1);
      assert.equal(logs1.data[0].action, "download_attachment");
      assert.equal(logs1.data[0].targetId, "dos-1");
      assert.equal(logs1.data[0].orgId, "org-a");
      assert.equal(logs1.data[0].filename, "revision-2025.pdf");
      assert.equal(logs1.data[0].actorId, "reviewer@kls.ch");

      // 4. Activate practice environment -> download succeeds, createCommand.guard suppresses new DisclosureEntry
      const envRes = await fetch(`${baseUrl}/api/env`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "default", mode: "practice" })
      });
      assert.equal(envRes.status, 201);

      const dlRes2 = await fetch(`${baseUrl}/api/dossiers/dos-1/blobs/${blobRef.blobId}`, {
        headers: {
          "x-usm-subject": "reviewer@kls.ch",
          "x-usm-roles": "umbrella"
        }
      });
      assert.equal(dlRes2.status, 200);

      const logsRes2 = await fetch(`${baseUrl}/api/disclosures`);
      const logs2 = await logsRes2.json();
      assert.equal(logs2.totalCount, 1);
    } finally {
      await consumer.stop();
      await http.close();
      db.close();
    }
  });

  it("verifies canonical SHA-256 SeedManifest files and fails fast on tampering, unlisted files, or path traversal", () => {
    const dir = mkdtempSync(join(tmpdir(), "usm-seed-manifest-"));
    try {
      const rulebookObj = {
        id: "rb-2025",
        period: { to: 2027, from: 2024 },
        thresholds: { minRatio: 0.8 }
      };
      const sha = computeCanonicalDocumentSha256(rulebookObj);
      // Formatting & key order differences must yield identical canonical SHA-256
      writeFileSync(
        join(dir, "rb-2025.rulebook.yaml"),
        "thresholds:\r\n  minRatio: 0.8\r\nid: rb-2025\r\nperiod:\r\n  from: 2024\r\n  to: 2027\r\n",
        "utf8"
      );
      const manifestPath = join(dir, "rulebook-manifest.yaml");
      writeFileSync(
        manifestPath,
        `usmVersion: "1.0"\nkind: SeedManifest\nmanifest: test-rulebooks\nversion: "1.0.0"\nfileSuffix: .rulebook.yaml\nentries:\n  - id: rb-2025\n    file: rb-2025.rulebook.yaml\n    sha256: "${sha}"\n`,
        "utf8"
      );

      const verified = verifySeedManifestFile(manifestPath);
      assert.equal(verified.entries.length, 1);
      assert.equal(verified.entries[0]!.id, "rb-2025");

      // Unlisted rogue file in directory -> fails fast
      writeFileSync(join(dir, "rogue.rulebook.yaml"), "id: rogue\n", "utf8");
      assert.throws(() => verifySeedManifestFile(manifestPath), /not listed/);
      rmSync(join(dir, "rogue.rulebook.yaml"));

      // Tampered content -> SHA-256 mismatch fails fast
      writeFileSync(
        join(dir, "rb-2025.rulebook.yaml"),
        "id: rb-2025\nperiod: { from: 2024, to: 2027 }\nthresholds: { minRatio: 0.5 }\n",
        "utf8"
      );
      assert.throws(() => verifySeedManifestFile(manifestPath), /SHA-256 mismatch/);

      // Path traversal filename -> fails fast
      writeFileSync(
        manifestPath,
        `usmVersion: "1.0"\nkind: SeedManifest\nmanifest: test-rulebooks\nversion: "1.0.0"\nentries:\n  - id: rb-2025\n    file: ../outside.yaml\n    sha256: "${sha}"\n`,
        "utf8"
      );
      assert.throws(() => verifySeedManifestFile(manifestPath), /invalid file name/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
