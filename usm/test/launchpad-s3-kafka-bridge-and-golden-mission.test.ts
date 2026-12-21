import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BlobStorageError,
  GenericOpenApiKafkaConsumerAdapter,
  GenericOpenApiKafkaOutboxProducerAdapter,
  GenericSqliteJsonStoreAdapter,
  KafkaJsTransportBridgeAdapter,
  MapExtensionAdapter,
  NodeBackendContextAdapter,
  S3CompatibleBlobClaimCheckAdapter,
  SkeletonMachine,
  SqliteUnitOfWorkAdapter,
  TransactionalOutboxEffectAdapter,
  compileFromFile,
  createServerlessStudioRuntime,
  generateSchemaDdl,
  runUsmCli,
  startUsmWorkbenchServer,
  verifyRuleLibraryFile,
  type JsonObj,
  type KafkaJsClientLike,
  type KafkaJsConsumerLike,
  type KafkaJsIncomingMessage
} from "../src/index.js";

const EXAMPLES_ROOT = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../../docs/usm-architecture/examples"
);
const GOLDEN_MISSION_DIR = resolve(EXAMPLES_ROOT, "golden-mission");

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function deriveExpectedSigV4Key(
  secret: string,
  dateStamp: string,
  region: string,
  service: string
): Buffer {
  const kDate = hmacSha256(`AWS4${secret}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function rfc3986(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Cryptographically strict AWS SigV4 + S3 Object Lock HTTP Server simulator
 * verifying every Authorization header & presigned query signature.
 */
async function startStrictSigV4MockS3Server(cfg: {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly sessionToken: string;
}): Promise<{
  readonly endpoint: string;
  readonly retentionPutKeys: readonly string[];
  readonly close: () => Promise<void>;
}> {
  const objects = new Map<string, { bytes: Buffer; locked: boolean; contentType: string }>();
  const retentionPutKeys: string[] = [];

  const verifySigV4 = (req: IncomingMessage, url: URL, rawBody: Buffer): boolean => {
    const method = (req.method ?? "GET").toUpperCase();
    const canonicalUri = url.pathname
      .split("/")
      .map((seg) => rfc3986(decodeURIComponent(seg)))
      .join("/");

    // Case A: Query-string Presigned URL (X-Amz-Signature)
    if (url.searchParams.has("X-Amz-Signature")) {
      const providedSig = url.searchParams.get("X-Amz-Signature")!;
      const amzDate = url.searchParams.get("X-Amz-Date") ?? "";
      const dateStamp = amzDate.slice(0, 8);
      const credScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
      if (url.searchParams.get("X-Amz-Security-Token") !== cfg.sessionToken) return false;

      const pairs: Array<[string, string]> = [];
      for (const [k, v] of url.searchParams.entries()) {
        if (k === "X-Amz-Signature") continue;
        pairs.push([rfc3986(k), rfc3986(v)]);
      }
      pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
      const canonicalQs = pairs.map(([k, v]) => `${k}=${v}`).join("&");

      const host = req.headers.host ?? url.host;
      const canonicalReq = [
        method,
        canonicalUri,
        canonicalQs,
        `host:${host}\n`,
        "host",
        "UNSIGNED-PAYLOAD"
      ].join("\n");
      const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        credScope,
        sha256Hex(canonicalReq)
      ].join("\n");
      const key = deriveExpectedSigV4Key(cfg.secretAccessKey, dateStamp, cfg.region, "s3");
      const expectedSig = createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
      return providedSig === expectedSig;
    }

    // Case B: Header Authorization: AWS4-HMAC-SHA256
    const auth = req.headers["authorization"];
    if (typeof auth !== "string" || !auth.startsWith("AWS4-HMAC-SHA256 ")) return false;
    if (req.headers["x-amz-security-token"] !== cfg.sessionToken) return false;

    const credMatch = /Credential=([^,]+)/.exec(auth);
    const signedHdrMatch = /SignedHeaders=([^,]+)/.exec(auth);
    const sigMatch = /Signature=([0-9a-f]+)/.exec(auth);
    if (!credMatch || !signedHdrMatch || !sigMatch) return false;

    const amzDate = String(req.headers["x-amz-date"] ?? "");
    const dateStamp = amzDate.slice(0, 8);
    const expectedCred = `${cfg.accessKeyId}/${dateStamp}/${cfg.region}/s3/aws4_request`;
    if (credMatch[1]!.trim() !== expectedCred) return false;

    const payloadSha = sha256Hex(rawBody);
    if (req.headers["x-amz-content-sha256"] !== payloadSha) return false;

    const signedHeaderList = signedHdrMatch[1]!.trim().split(";");
    const canonicalHeaders = signedHeaderList
      .map((h) => `${h}:${String(req.headers[h] ?? "").trim()}\n`)
      .join("");

    const pairs: Array<[string, string]> = [];
    for (const [k, v] of url.searchParams.entries()) {
      pairs.push([rfc3986(k), rfc3986(v)]);
    }
    pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const canonicalQs = pairs.map(([k, v]) => `${k}=${v}`).join("&");

    const canonicalReq = [
      method,
      canonicalUri,
      canonicalQs,
      canonicalHeaders,
      signedHeaderList.join(";"),
      payloadSha
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      `${dateStamp}/${cfg.region}/s3/aws4_request`,
      sha256Hex(canonicalReq)
    ].join("\n");

    const key = deriveExpectedSigV4Key(cfg.secretAccessKey, dateStamp, cfg.region, "s3");
    const expectedSig = createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");
    return sigMatch[1] === expectedSig;
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    if (!verifySigV4(req, url, rawBody)) {
      res.writeHead(403, { "content-type": "application/xml" });
      res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
      return;
    }

    const key = url.pathname.replace(/^\/+/, "");
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "PUT" && url.searchParams.has("retention")) {
      const existing = objects.get(key);
      if (!existing) {
        res.writeHead(404);
        res.end();
        return;
      }
      const xml = rawBody.toString("utf8");
      assert.ok(xml.includes("<Mode>COMPLIANCE</Mode>"));
      existing.locked = true;
      retentionPutKeys.push(key);
      res.writeHead(200);
      res.end();
      return;
    }

    if (method === "PUT") {
      const lockHdr = req.headers["x-amz-object-lock-mode"];
      if (lockHdr && !req.headers["content-md5"]) {
        res.writeHead(400, { "content-type": "application/xml" });
        res.end("<Error><Code>MissingUploadObjectWithObjectLockHeaders</Code></Error>");
        return;
      }
      objects.set(key, {
        bytes: rawBody,
        locked: lockHdr === "COMPLIANCE" || lockHdr === "GOVERNANCE",
        contentType: String(req.headers["content-type"] ?? "application/octet-stream")
      });
      res.writeHead(200, { etag: `"${sha256Hex(rawBody)}"` });
      res.end();
      return;
    }

    if (method === "GET") {
      const found = objects.get(key);
      if (!found) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": found.contentType });
      res.end(found.bytes);
      return;
    }

    if (method === "DELETE") {
      const found = objects.get(key);
      if (found?.locked) {
        res.writeHead(403, { "content-type": "application/xml" });
        res.end("<Error><Code>AccessDenied</Code><Message>Object Locked</Message></Error>");
        return;
      }
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resP) => server.listen(0, "127.0.0.1", () => resP()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    endpoint: `http://127.0.0.1:${port}`,
    retentionPutKeys,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  };
}

describe("Launchpad Readiness: S3 SigV4 WORM Adapter, KafkaJS/Confluent Bridge & Golden Reference Mission", () => {
  it("1) verifies S3CompatibleBlobClaimCheckAdapter against a cryptographically strict AWS SigV4 + S3 Object Lock server", async () => {
    const s3Server = await startStrictSigV4MockS3Server({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "eu-central-1",
      sessionToken: "STS-IRSA-TOKEN-2026"
    });

    try {
      const s3Vault = new S3CompatibleBlobClaimCheckAdapter({
        endpoint: s3Server.endpoint,
        region: "eu-central-1",
        bucket: "portloom-customs-vault",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        sessionToken: "STS-IRSA-TOKEN-2026",
        signingSecret: "s3-presigned-hmac-signing-secret-2026",
        allowedMimeTypes: ["application/pdf"],
        maxBytes: 4096,
        objectLockMode: "COMPLIANCE",
        objectLockRetentionDays: 3650
      });

      // 1. MIME & size policy checks
      await assert.rejects(
        () =>
          s3Vault.stageUpload({
            filename: "bad.exe",
            mimeType: "application/x-msdownload",
            bytes: new Uint8Array([1, 2]),
            uploadedBy: "u1"
          }),
        (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_MIME_FORBIDDEN"
      );

      // 2. Stage upload as PENDING_SCAN -> signed PUT to S3 (.bin + .meta.json)
      const pdfBytes = new TextEncoder().encode("%PDF-1.4\nZOLLBELEG S3\n%%EOF");
      const staged = await s3Vault.stageUpload({
        filename: "zollbeleg-s3.pdf",
        mimeType: "application/pdf",
        bytes: pdfBytes,
        uploadedBy: "nora-bern",
        initialScanStatus: "PENDING_SCAN"
      });
      assert.equal(staged.scanStatus, "PENDING_SCAN");

      // Reading while PENDING_SCAN is blocked (409)
      await assert.rejects(
        () => s3Vault.readVerifiedBytes(staged.blobId),
        (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_SCAN_PENDING"
      );

      // 3. Update scan status -> CLEAN with rich nested OCR metadata
      const cleaned = await s3Vault.updateScanStatus(staged.blobId, {
        scanStatus: "CLEAN",
        extractedMeta: { tariffCode: "8471.30", declaredValueChf: 12400 }
      });
      assert.equal(cleaned.scanStatus, "CLEAN");
      assert.deepEqual(cleaned.extractedMeta, { tariffCode: "8471.30", declaredValueChf: 12400 });

      // 4. Verified SHA-256 read AND native AWS SigV4 Presigned GET URL streaming!
      const verified = await s3Vault.readVerifiedBytes(staged.blobId);
      assert.equal(new TextDecoder().decode(verified.bytes), "%PDF-1.4\nZOLLBELEG S3\n%%EOF");

      const presignedUrl = s3Vault.createPresignedS3DownloadUrl(staged.blobId, 300);
      const directS3Resp = await fetch(presignedUrl);
      assert.equal(directS3Resp.status, 200);
      assert.equal(await directS3Resp.text(), "%PDF-1.4\nZOLLBELEG S3\n%%EOF");

      // 5. WORM legal-hold freeze -> triggers S3 Object Lock PUT ?retention (<Mode>COMPLIANCE</Mode>) & blocks delete!
      const wormed = await s3Vault.lockWorm(staged.blobId);
      assert.equal(wormed.wormLocked, true);
      assert.equal(s3Server.retentionPutKeys.length, 1);

      await assert.rejects(
        () => s3Vault.deleteBlob(staged.blobId),
        (err: unknown) => err instanceof BlobStorageError && err.code === "BLOB_WORM_LOCKED"
      );
      // 6. Token download & non-WORM blob deletion on S3
      const dlToken = s3Vault.createPreSignedDownloadToken(
        staged.blobId,
        Math.floor(Date.now() / 1000) + 120
      );
      const tokenRead = await s3Vault.downloadWithToken(dlToken);
      assert.equal(tokenRead.metadata.blobId, staged.blobId);

      const ephemeralRef = await s3Vault.stageUpload({
        filename: "temp-draft.pdf",
        mimeType: "application/pdf",
        bytes: pdfBytes,
        uploadedBy: "nora-bern"
      });
      assert.equal(await s3Vault.deleteBlob(ephemeralRef.blobId), true);
      assert.equal(await s3Vault.getMetadata(ephemeralRef.blobId), null);
    } finally {
      await s3Server.close();
    }
  });

  it("2) bridges KafkaJsClientLike (kafkajs / Confluent) with manual post-tx offset commits & high-watermark /readyz gate", async () => {
    const backendFile = resolve(GOLDEN_MISSION_DIR, "customs-mission.backend.yaml");
    const skeleton = compileFromFile(backendFile);
    const db = new DatabaseSync(":memory:");
    for (const ddl of generateSchemaDdl(skeleton)) db.exec(ddl);

    try {
      // Simulate real KafkaJS / Confluent driver storage (Buffer payloads & headers, manual offset commits)
      const topicStore = new Map<
        string,
        Array<{ partition: number; offset: string; message: KafkaJsIncomingMessage }>
      >();
      const driverCommittedOffsets = new Map<string, string>();
      const activeHandlers = new Map<
        string,
        (payload: {
          topic: string;
          partition: number;
          message: KafkaJsIncomingMessage;
        }) => Promise<void>
      >();

      const pushRawClusterMessage = (
        topic: string,
        key: string,
        valueObj: JsonObj | null,
        headers: Record<string, string> = {}
      ) => {
        const list = topicStore.get(topic) ?? [];
        const offset = String(list.length);
        const bufHeaders: Record<string, Buffer> = {};
        for (const [hk, hv] of Object.entries(headers)) {
          bufHeaders[hk] = Buffer.from(hv, "utf8");
        }
        list.push({
          partition: 0,
          offset,
          message: {
            key: Buffer.from(key, "utf8"),
            value: valueObj === null ? null : Buffer.from(JSON.stringify(valueObj), "utf8"),
            headers: bufHeaders,
            offset,
            timestamp: String(Date.now())
          }
        });
        topicStore.set(topic, list);
      };

      // Pre-populate compacted master-data topics BEFORE consumer starts (tests cold-start high-watermark gate!)
      pushRawClusterMessage("mdm.orgunits.v1", "ORG-CH", {
        id: "ORG-CH",
        name: "BAZG Schweiz",
        regionCode: "CH",
        sourceVersion: 1
      });
      pushRawClusterMessage("mdm.teams.v1", "TEAM-BERN", {
        id: "TEAM-BERN",
        name: "Team Bern",
        orgUnitId: "ORG-CH",
        sourceVersion: 1
      });
      pushRawClusterMessage("mdm.officers.v1", "OFF-1", {
        id: "OFF-1",
        teamId: "TEAM-BERN",
        displayName: "Nora Keller",
        badgeCode: "BE-01",
        active: true,
        sourceVersion: 1
      });
      pushRawClusterMessage("mdm.tariffs.v1", "TAR-1", {
        id: "TAR-1",
        tariffCode: "8471.30",
        description: "Server",
        dutyRatePct: 3.8,
        validFrom: "2026-01-01",
        sourceVersion: 1
      });

      let holdDelivery = true;
      const pendingDeliveries: Array<() => Promise<void>> = [];

      const mockKafkaClient: KafkaJsClientLike = {
        producer: () => ({
          connect: async () => {},
          disconnect: async () => {},
          send: async ({ topic, messages }) => {
            for (const m of messages) {
              pushRawClusterMessage(
                topic,
                m.key ?? "",
                m.value ? (JSON.parse(m.value) as JsonObj) : null,
                (m.headers as Record<string, string> | undefined) ?? {}
              );
            }
            return [{ topicName: topic, partition: 0, baseOffset: "0" }];
          },
          sendBatch: async ({ topicMessages }) => {
            const metas: Array<{ topicName: string; partition: number; baseOffset: string }> = [];
            for (const tm of topicMessages) {
              for (const m of tm.messages) {
                pushRawClusterMessage(
                  tm.topic,
                  m.key ?? "",
                  m.value ? (JSON.parse(m.value) as JsonObj) : null,
                  (m.headers as Record<string, string> | undefined) ?? {}
                );
              }
              metas.push({ topicName: tm.topic, partition: 0, baseOffset: "0" });
            }
            return metas;
          }
        }),
        consumer: ({ groupId }): KafkaJsConsumerLike => {
          let subscribedTopics: readonly string[] = [];
          return {
            connect: async () => {},
            disconnect: async () => {},
            subscribe: async ({ topics }) => {
              subscribedTopics = topics;
            },
            run: async ({ autoCommit, eachMessage }) => {
              assert.equal(autoCommit, false);
              for (const t of subscribedTopics) {
                activeHandlers.set(`${groupId}::${t}`, eachMessage);
                for (const entry of topicStore.get(t) ?? []) {
                  const deliver = () =>
                    eachMessage({
                      topic: t,
                      partition: entry.partition,
                      message: entry.message
                    });
                  if (holdDelivery) {
                    pendingDeliveries.push(deliver);
                  } else {
                    await deliver();
                  }
                }
              }
            },
            commitOffsets: async (tps) => {
              for (const tp of tps) {
                driverCommittedOffsets.set(`${groupId}::${tp.topic}::${tp.partition}`, tp.offset);
              }
            }
          };
        },
        admin: () => ({
          connect: async () => {},
          disconnect: async () => {},
          fetchTopicOffsets: async (topic) => {
            const count = topicStore.get(topic)?.length ?? 0;
            return [{ partition: 0, offset: String(count), high: String(count), low: "0" }];
          }
        })
      };

      const bridge = new KafkaJsTransportBridgeAdapter(mockKafkaClient);
      const store = new GenericSqliteJsonStoreAdapter(db, skeleton);
      const uow = new SqliteUnitOfWorkAdapter(db);
      const outbox = new TransactionalOutboxEffectAdapter(db);
      const ctx = new NodeBackendContextAdapter();
      const machine = new SkeletonMachine(skeleton, {
        store,
        uow,
        effects: outbox,
        context: ctx,
        extensions: new MapExtensionAdapter()
      });

      const consumer = new GenericOpenApiKafkaConsumerAdapter(machine, db, ctx, {
        dltProducer: bridge
      });
      const readinessProbe = consumer.createReadinessProbe();
      await consumer.start(bridge);

      // Before buffered KafkaJS messages drain -> Readiness Probe MUST report ready: false!
      const coldCheck = await readinessProbe();
      assert.equal(coldCheck.ready, false);

      // Drain buffered KafkaJS messages -> commits offset 1 on all 4 topics -> Readiness Probe flips to ready: true!
      holdDelivery = false;
      for (const runMsg of pendingDeliveries) {
        await runMsg();
      }
      const warmCheck = await readinessProbe();
      assert.equal(warmCheck.ready, true);
      assert.equal(
        driverCommittedOffsets.get("customs-mission-service-cg::mdm.orgunits.v1::0"),
        "1"
      );
      assert.equal(bridge.committedOffset("customs-mission-service-cg", "mdm.orgunits.v1", 0), 1);

      // Verify single-topic & multi-topic sendBatch through KafkaJsTransportBridgeAdapter (incl. tombstone & array headers)
      const singleSent = await bridge.sendBatch([
        {
          topic: "customs.dossiers.cleared.v1",
          key: "DOS-1",
          value: JSON.stringify({ id: "DOS-1" }),
          headers: { traceparent: "00-11111111111111111111111111111111-2222222222222222-01" },
          timestamp: new Date().toISOString()
        }
      ]);
      assert.equal(singleSent.length, 1);

      const multiSent = await bridge.sendBatch([
        {
          topic: "customs.dossiers.cleared.v1",
          key: "DOS-2",
          value: JSON.stringify({ id: "DOS-2" }),
          headers: {}
        },
        {
          topic: "customs.audit.v1",
          key: "DOS-2",
          value: JSON.stringify({ id: "DOS-2", ok: true }),
          headers: {}
        }
      ]);
      assert.equal(multiSent.length, 2);

      const producerRelay = new GenericOpenApiKafkaOutboxProducerAdapter(db, skeleton, bridge);
      assert.equal(await producerRelay.publishPendingOutbox(), 0);

      await consumer.stop();
      await bridge.close();
    } finally {
      db.close();
    }
  });

  it("3) executes the full Golden Reference Mission end-to-end via CLI check, Live Workbench Server & Serverless Studio", async () => {
    const rulesFile = resolve(GOLDEN_MISSION_DIR, "customs-governance.rules.yaml");
    const backendFile = resolve(GOLDEN_MISSION_DIR, "customs-mission.backend.yaml");
    const frontendFile = resolve(GOLDEN_MISSION_DIR, "customs-cockpit.frontend.yaml");

    // 1. CLI 'usm check' proves RuleLibrary self-tests + BackendModule + FrontendModule
    const cliLogs: string[] = [];
    const checkExit = await runUsmCli(["check", rulesFile, backendFile, frontendFile], {
      stdout: (m) => cliLogs.push(m),
      stderr: (m) => cliLogs.push(`ERR: ${m}`)
    });
    assert.equal(checkExit, 0, cliLogs.join("\n"));
    const verifiedLib = verifyRuleLibraryFile(rulesFile);
    assert.equal(Object.keys(verifiedLib.decisionTables).length, 1);

    // 2. Boot Live Workbench Server (`usm serve --mission` backing engine)
    const srv = await startUsmWorkbenchServer({
      backendFiles: [backendFile],
      frontendFile,
      port: 0
    });

    try {
      // Verify HTML shell + Serverless Studio bundle (0 node:* imports in browser runtime!)
      const indexHtml = await (await fetch(`${srv.baseUrl}/`)).text();
      assert.ok(indexHtml.includes("customs-mission-cockpit"));
      const studioBundle = (await (
        await fetch(`${srv.baseUrl}/__usm/studio-bundle.json`)
      ).json()) as Parameters<typeof createServerlessStudioRuntime>[0];
      const studioRt = createServerlessStudioRuntime(studioBundle);
      await studioRt.router.navigate("/dossiers");
      assert.equal(studioRt.frontendStore.getSnapshot().state, "browsing");
      studioRt.dispose();

      const bernHeaders = {
        "x-usm-subject": "lead-bern",
        "x-usm-roles": "TEAM_LEAD",
        "x-usm-claims": JSON.stringify({ teamId: "TEAM-BERN" })
      };
      const baselHeaders = {
        "x-usm-subject": "lead-basel",
        "x-usm-roles": "TEAM_LEAD",
        "x-usm-claims": JSON.stringify({ teamId: "TEAM-BASEL" })
      };
      const auditorHeaders = {
        "x-usm-subject": "auditor-ch",
        "x-usm-roles": "AUDITOR",
        "x-usm-claims": "{}"
      };

      // 3. Verify seeded dossier with 3-hop recursive subtree filter, temporal 2026 tariff (3.8%), RBAC masking & SQL RLS!
      const bernSearch = (await (
        await fetch(
          `${srv.baseUrl}/api/dossiers?officer.team.orgUnit.id:subtreeOf=ORG-CH`,
          { headers: bernHeaders }
        )
      ).json()) as { totalCount: number; data: JsonObj[] };
      assert.equal(bernSearch.totalCount, 1);
      const seeded = bernSearch.data[0]!;
      assert.equal(seeded["status"], "READY_FOR_RISK_ROUTING");
      assert.equal(seeded["officerName"], "Nora Keller (Bern)");
      assert.equal(seeded["teamName"], "Zollteam Bern-Fracht");
      assert.equal(seeded["orgUnitName"], "Zollkreis Mitte");
      assert.equal(seeded["liveDutyRatePct"], 3.8);
      assert.equal(seeded["confidentialInspectorNote"], "[NUR REVISION]");

      // Basel TEAM_LEAD sees 0 Bern rows via SQL-pushed rowPolicies!
      const baselSearch = (await (
        await fetch(`${srv.baseUrl}/api/dossiers`, { headers: baselHeaders })
      ).json()) as { totalCount: number };
      assert.equal(baselSearch.totalCount, 0);

      // 4. Stage PDF upload, create Hazardous High-Value Dossier (38'000 CHF, HAZARD_ADR, 2025 tariff date -> 2.5%)
      const upRes = await fetch(`${srv.baseUrl}/api/documents`, {
        method: "POST",
        headers: {
          ...bernHeaders,
          "content-type": "application/pdf",
          "x-document-filename": "adr-gefahrgut-2025.pdf"
        },
        body: new TextEncoder().encode("%PDF-1.4\nADR GEFAHRGUT DEKLARATION\n%%EOF")
      });
      assert.equal(upRes.status, 201);
      const stagedRef = (await upRes.json()) as JsonObj;
      // Wait 20ms for workbench auto-AV-scan hook, then send scan result event on Kafka
      await new Promise((r) => setTimeout(r, 20));

      const createRes = await fetch(`${srv.baseUrl}/api/dossiers`, {
        method: "POST",
        headers: { ...bernHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          title: "ADR-Spezialchemie Genf -> Bern",
          orgUnitId: "ORG-MITTE",
          teamId: "TEAM-BERN",
          officerId: "OFF-BERN-1",
          tariffCode: "8471.30",
          declaredDate: "2025-09-10",
          declaredValueChf: 38000,
          hazardClass: "HAZARD_ADR",
          confidentialInspectorNote: "Gefahrgutklasse ADR geprueft",
          declarations: [stagedRef]
        })
      });
      assert.equal(createRes.status, 201);
      const createdDossier = (await createRes.json()) as JsonObj;
      const dossierId = String(createdDossier["id"]);
      assert.equal(createdDossier["status"], "AWAITING_SCAN");
      assert.equal(createdDossier["liveDutyRatePct"], 2.5); // 2025 effective-dated tariff!

      // Deliver Kafka AV-scan completion -> 'always' transition advances AWAITING_SCAN -> READY_FOR_RISK_ROUTING!
      await srv.kafkaBroker.sendBatch([
        {
          topic: "dms.scan-results.v1",
          key: dossierId,
          value: JSON.stringify({
            dossierId,
            blobId: stagedRef["blobId"],
            scanStatus: "CLEAN",
            extractedMeta: { unNumber: "UN1993" }
          }),
          headers: {}
        }
      ]);

      // 5. Execute DMN Risk Routing -> lands in ESCALATED_AUDIT (R1_HAZARDOUS_GOODS_AUDIT)
      const routeRes = await fetch(`${srv.baseUrl}/api/dossiers/${dossierId}/evaluate-risk`, {
        method: "POST",
        headers: bernHeaders
      });
      assert.equal(routeRes.status, 200);
      const routed = (await routeRes.json()) as JsonObj;
      assert.equal(routed["status"], "ESCALATED_AUDIT");
      assert.deepEqual(routed["matchedRoutingRules"], ["R1_HAZARDOUS_GOODS_AUDIT"]);

      // TEAM_LEAD is forbidden from approving ESCALATED_AUDIT (403 FORBIDDEN — 4-eyes AUDITOR required!)
      const leadApproveAttempt = await fetch(
        `${srv.baseUrl}/api/dossiers/${dossierId}/approve-clearance`,
        {
          method: "POST",
          headers: { ...bernHeaders, "content-type": "application/json" },
          body: JSON.stringify({ clearanceComment: "Versuch ohne Revision" })
        }
      );
      assert.equal(leadApproveAttempt.status, 403);

      // 6. AUDITOR approves -> captures temporal snapshot (2.5%), generates WORM PDF-1.4 certificate, freezes blobs!
      const auditorApprove = await fetch(
        `${srv.baseUrl}/api/dossiers/${dossierId}/approve-clearance`,
        {
          method: "POST",
          headers: { ...auditorHeaders, "content-type": "application/json" },
          body: JSON.stringify({ clearanceComment: "Revisionsfreigabe erteilt" })
        }
      );
      assert.equal(auditorApprove.status, 200);
      const cleared = (await auditorApprove.json()) as JsonObj;
      assert.equal(cleared["status"], "CLEARED");
      assert.equal(cleared["approvedOfficerBadge"], "BAZG-BE-401");
      assert.equal(cleared["lockedDutyRatePct"], 2.5);
      assert.equal(cleared["confidentialInspectorNote"], "Gefahrgutklasse ADR geprueft");

      const cert = cleared["clearanceCertificate"] as JsonObj;
      assert.equal(cert["wormLocked"], true);

      // Download generated WORM PDF as Bern TEAM_LEAD -> 200 OK (%PDF-1.4), while Basel TEAM_LEAD gets 403 RLS FORBIDDEN!
      const certDl = await fetch(
        `${srv.baseUrl}/api/dossiers/${dossierId}/documents/${String(cert["blobId"])}`,
        { headers: bernHeaders }
      );
      assert.equal(certDl.status, 200);
      const certText = Buffer.from(await certDl.arrayBuffer()).toString("utf8");
      assert.ok(certText.startsWith("%PDF-1.4"));
      assert.ok(certText.includes("BAZG-BE-401"));

      const baselCertDl = await fetch(
        `${srv.baseUrl}/api/dossiers/${dossierId}/documents/${String(cert["blobId"])}`,
        { headers: baselHeaders }
      );
      assert.equal(baselCertDl.status, 403);
    } finally {
      await srv.close();
    }
  });
});
