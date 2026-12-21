import type { DatabaseSync } from "node:sqlite";
import { getPathValue } from "../../kernel/json-logic.js";
import type { ExecutionResult, PrincipalContext, Violation } from "../../kernel/ports.js";
import type { SkeletonMachine } from "../../kernel/skeleton-machine.js";
import type {
  ApplicationSkeleton,
  CompiledFieldDescriptor,
  CompiledKafkaInboundPlan,
  CompiledKafkaOutboundPlan,
  CompiledModelPlan,
  JsonObj
} from "../../kernel/skeleton-types.js";
import {
  InstrumentedMachineDecorator,
  formatTraceparent,
  parseOrCreateTraceContext,
  type ReadinessCheckResult,
  type ReadinessProbe,
  type UsmObservabilityHub
} from "./observability.js";
import {
  toOperationalLedger,
  type ClaimedWorkDisposition,
  type OperationalLedgerPort
} from "./operational-ledger.js";
import type { NodeBackendContextAdapter } from "./runtime-context.js";
import type { UsmSseLivePushHub } from "./sse-live-push.js";

export interface KafkaWireRecord {
  readonly topic: string;
  readonly key: string | null;
  readonly value: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timestamp?: string;
}

export interface KafkaDeliveredRecord extends KafkaWireRecord {
  readonly partition: number;
  readonly offset: string;
  readonly timestamp: string;
}

export interface KafkaProducerTransportPort {
  sendBatch(records: readonly KafkaWireRecord[]): Promise<readonly KafkaDeliveredRecord[] | void>;
}

export interface KafkaSubscriptionHandle {
  readonly stop: () => Promise<void>;
}

export interface KafkaConsumerTransportPort {
  subscribe(
    topics: readonly string[],
    consumerGroup: string,
    onRecord: (record: KafkaDeliveredRecord) => Promise<void>
  ): Promise<KafkaSubscriptionHandle>;
  getEndOffsets?(
    topics: readonly string[]
  ): Promise<Readonly<Record<string, Readonly<Record<number, number>>>>>;
  getCommittedOffsets?(
    consumerGroup: string,
    topics: readonly string[]
  ): Promise<Readonly<Record<string, Readonly<Record<number, number>>>>>;
  committedOffset?(consumerGroup: string, topic: string, partition: number): number;
}

/**
 * Deterministic multi-partition In-Memory Kafka Broker for local development,
 * Studio simulations, and zero-Docker E2E contract tests.
 * Uses deterministic key-hash partitioning (preserving per-key causal ordering)
 * and manual per-consumerGroup offset tracking (autoCommit = false semantics).
 */
export class InMemoryKafkaBroker implements KafkaProducerTransportPort, KafkaConsumerTransportPort {
  private readonly partitionsByTopic = new Map<string, KafkaDeliveredRecord[][]>();
  private readonly offsetsByGroup = new Map<string, number>();
  private readonly liveSubscribers: Array<{
    readonly topics: ReadonlySet<string>;
    readonly consumerGroup: string;
    readonly onRecord: (record: KafkaDeliveredRecord) => Promise<void>;
    active: boolean;
  }> = [];

  constructor(private readonly defaultPartitions = 4) {}

  hasSubscribersForTopic(topic: string): boolean {
    return this.liveSubscribers.some((s) => s.active && s.topics.has(topic));
  }

  async sendBatch(records: readonly KafkaWireRecord[]): Promise<readonly KafkaDeliveredRecord[]> {
    const delivered: KafkaDeliveredRecord[] = [];

    for (const rec of records) {
      const partitions = this.ensureTopic(rec.topic);
      const partIdx =
        rec.key !== null && rec.key.length > 0
          ? hashPartitionKey(rec.key, partitions.length)
          : 0;
      const bucket = partitions[partIdx]!;
      const committed: KafkaDeliveredRecord = {
        topic: rec.topic,
        key: rec.key,
        value: rec.value,
        headers: { ...rec.headers },
        partition: partIdx,
        offset: String(bucket.length),
        timestamp: rec.timestamp ?? new Date().toISOString()
      };
      bucket.push(committed);
      delivered.push(committed);
    }

    // Deliver sequentially to active subscribers (advancing committed offset only after handler resolves!)
    for (const sub of [...this.liveSubscribers]) {
      if (!sub.active) continue;
      for (const d of delivered) {
        if (!sub.topics.has(d.topic)) continue;
        await this.drainPartitionForSubscriber(sub.consumerGroup, d.topic, d.partition, sub.onRecord);
      }
    }

    return delivered;
  }

  async subscribe(
    topics: readonly string[],
    consumerGroup: string,
    onRecord: (record: KafkaDeliveredRecord) => Promise<void>
  ): Promise<KafkaSubscriptionHandle> {
    const topicSet = new Set(topics);
    for (const t of topicSet) {
      const partitions = this.ensureTopic(t);
      for (let p = 0; p < partitions.length; p++) {
        await this.drainPartitionForSubscriber(consumerGroup, t, p, onRecord);
      }
    }

    const entry = {
      topics: topicSet,
      consumerGroup,
      onRecord,
      active: true
    };
    this.liveSubscribers.push(entry);

    return {
      stop: async () => {
        entry.active = false;
        const idx = this.liveSubscribers.indexOf(entry);
        if (idx >= 0) this.liveSubscribers.splice(idx, 1);
      }
    };
  }

  readTopic(topic: string): readonly KafkaDeliveredRecord[] {
    const partitions = this.partitionsByTopic.get(topic);
    if (!partitions) return [];
    return partitions
      .flat()
      .sort((a, b) =>
        a.timestamp === b.timestamp
          ? a.partition - b.partition || Number(a.offset) - Number(b.offset)
          : a.timestamp.localeCompare(b.timestamp)
      );
  }

  readPartition(topic: string, partition: number): readonly KafkaDeliveredRecord[] {
    return [...(this.partitionsByTopic.get(topic)?.[partition] ?? [])];
  }

  committedOffset(consumerGroup: string, topic: string, partition: number): number {
    return this.offsetsByGroup.get(`${consumerGroup}::${topic}::${partition}`) ?? 0;
  }

  async getEndOffsets(
    topics: readonly string[]
  ): Promise<Readonly<Record<string, Readonly<Record<number, number>>>>> {
    const out: Record<string, Record<number, number>> = {};
    for (const topic of topics) {
      const partitions = this.ensureTopic(topic);
      const partOffsets: Record<number, number> = {};
      for (let p = 0; p < partitions.length; p++) {
        partOffsets[p] = partitions[p]!.length;
      }
      out[topic] = partOffsets;
    }
    return out;
  }

  private ensureTopic(topic: string): KafkaDeliveredRecord[][] {
    let existing = this.partitionsByTopic.get(topic);
    if (!existing) {
      existing = Array.from({ length: Math.max(1, this.defaultPartitions) }, () => []);
      this.partitionsByTopic.set(topic, existing);
    }
    return existing;
  }

  private async drainPartitionForSubscriber(
    consumerGroup: string,
    topic: string,
    partition: number,
    onRecord: (record: KafkaDeliveredRecord) => Promise<void>
  ): Promise<void> {
    const bucket = this.ensureTopic(topic)[partition]!;
    const offsetKey = `${consumerGroup}::${topic}::${partition}`;
    let cursor = this.offsetsByGroup.get(offsetKey) ?? 0;
    while (cursor < bucket.length) {
      const rec = bucket[cursor]!;
      await onRecord(rec);
      cursor += 1;
      this.offsetsByGroup.set(offsetKey, cursor);
    }
  }
}

function hashPartitionKey(key: string, partitionCount: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % partitionCount;
}

/**
 * Validates a JSON message payload against a compiled OpenAPI 3.1 Message Schema (CompiledModelPlan).
 */
export function validateOpenApiMessagePayload(
  payload: unknown,
  modelPlan: CompiledModelPlan | undefined
): readonly Violation[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [{ errorKey: "message.payload.mustBeJsonObject" }];
  }
  if (!modelPlan) return [];
  const violations: Violation[] = [];
  validateObjectFields(payload as JsonObj, modelPlan.fields, "", violations);
  return violations;
}

function validateObjectFields(
  obj: JsonObj,
  fields: Readonly<Record<string, CompiledFieldDescriptor>>,
  prefix: string,
  out: Violation[]
): void {
  for (const [fName, desc] of Object.entries(fields)) {
    if (desc.readOnly) continue;
    const path = prefix ? `${prefix}.${fName}` : fName;
    const val = obj[fName];

    if (desc.required && (val === undefined || val === null || val === "")) {
      out.push({ field: path, errorKey: `openapi.message.${path}.required` });
      continue;
    }
    if (val === undefined || val === null) continue;

    validateFieldValue(val, desc, path, out);
  }
}

function validateFieldValue(
  val: unknown,
  desc: CompiledFieldDescriptor,
  path: string,
  out: Violation[]
): void {
  switch (desc.type) {
    case "string": {
      if (typeof val !== "string") {
        out.push({ field: path, errorKey: `openapi.message.${path}.type.string` });
        return;
      }
      if (desc.minLength !== undefined && val.length < desc.minLength) {
        out.push({ field: path, errorKey: `openapi.message.${path}.minLength` });
      }
      if (desc.maxLength !== undefined && val.length > desc.maxLength) {
        out.push({ field: path, errorKey: `openapi.message.${path}.maxLength` });
      }
      if (desc.pattern !== undefined && !new RegExp(desc.pattern).test(val)) {
        out.push({ field: path, errorKey: `openapi.message.${path}.pattern` });
      }
      break;
    }
    case "integer": {
      if (typeof val !== "number" || !Number.isInteger(val)) {
        out.push({ field: path, errorKey: `openapi.message.${path}.type.integer` });
        return;
      }
      if (desc.minimum !== undefined && val < desc.minimum) {
        out.push({ field: path, errorKey: `openapi.message.${path}.minimum` });
      }
      if (desc.maximum !== undefined && val > desc.maximum) {
        out.push({ field: path, errorKey: `openapi.message.${path}.maximum` });
      }
      break;
    }
    case "number": {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        out.push({ field: path, errorKey: `openapi.message.${path}.type.number` });
        return;
      }
      if (desc.minimum !== undefined && val < desc.minimum) {
        out.push({ field: path, errorKey: `openapi.message.${path}.minimum` });
      }
      if (desc.maximum !== undefined && val > desc.maximum) {
        out.push({ field: path, errorKey: `openapi.message.${path}.maximum` });
      }
      break;
    }
    case "boolean": {
      if (typeof val !== "boolean") {
        out.push({ field: path, errorKey: `openapi.message.${path}.type.boolean` });
        return;
      }
      break;
    }
    case "array": {
      if (!Array.isArray(val)) {
        out.push({ field: path, errorKey: `openapi.message.${path}.type.array` });
        return;
      }
      if (desc.items) {
        for (let i = 0; i < val.length; i++) {
          validateFieldValue(val[i], desc.items, `${path}[${i}]`, out);
        }
      }
      break;
    }
    case "object": {
      if (typeof val !== "object" || val === null || Array.isArray(val)) {
        out.push({ field: path, errorKey: `openapi.message.${path}.type.object` });
        return;
      }
      if (desc.properties) {
        validateObjectFields(val as JsonObj, desc.properties, path, out);
      }
      break;
    }
  }

  if (desc.enumValues && !desc.enumValues.includes(val as string | number)) {
    out.push({ field: path, errorKey: `openapi.message.${path}.enum` });
  }
}

/**
 * Driven Outbound Kafka Producer Relay Adapter:
 * Drains transactional `usm_outbox`, validates outgoing JSON messages against their compiled
 * OpenAPI 3.1 Message Schema, attaches deterministic Kafka partition keys + W3C traceparent /
 * idempotency headers, publishes to Kafka, and quarantines poison outbox rows after `maxAttempts`.
 */
export class GenericOpenApiKafkaOutboxProducerAdapter {
  private readonly producerPlans: Readonly<Record<string, CompiledKafkaOutboundPlan>>;
  private readonly ledger: OperationalLedgerPort;
  private readonly maxAttempts: number;
  private readonly batchSize: number;
  private readonly observability?: UsmObservabilityHub;

  constructor(
    dbOrLedger: DatabaseSync | OperationalLedgerPort,
    private readonly skeleton: ApplicationSkeleton,
    private readonly producerTransport: KafkaProducerTransportPort,
    options?: {
      readonly maxAttempts?: number;
      readonly batchSize?: number;
      readonly observability?: UsmObservabilityHub;
    }
  ) {
    this.ledger = toOperationalLedger(dbOrLedger);
    this.producerPlans = skeleton.adapterPlans.kafkaProducers ?? {};
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    this.batchSize = Math.max(1, options?.batchSize ?? 100);
    this.observability = options?.observability;
  }

  async publishPendingOutbox(
    asOfIsoTimestamp = new Date().toISOString(),
    topicFilter?: (topic: string) => boolean
  ): Promise<number> {
    return this.ledger.runPendingOutboxBatch(
      asOfIsoTimestamp,
      this.batchSize,
      this.skeleton.moduleId,
      async (row): Promise<ClaimedWorkDisposition> => {
        const eventName = row.eventName;
        const plan = this.producerPlans[eventName];
        if (!plan || (topicFilter && !topicFilter(plan.topic))) return { action: "SKIP" };

        const aggregateId = row.aggregateId;
        const aggregateVersion = row.aggregateVersion;
        const principalSubject = row.principalSubject;
        const payload = row.payload;
        const nextAttempts = row.attemptCount + 1;

        if (plan.messageModelId && !plan.includeDiff) {
          const modelPlan = this.skeleton.models[plan.messageModelId];
          const violations = validateOpenApiMessagePayload(payload, modelPlan);
          if (violations.length > 0) {
            const msg = `Outbound OpenAPI message schema violation on '${eventName}': ${violations
              .map((v) => v.errorKey)
              .join(", ")}`;
            return {
              action: "QUARANTINE",
              nextAttempts,
              errorCode: "OPENAPI_MESSAGE_CONTRACT_VIOLATION",
              errorMessage: msg,
              deadLetterModuleId: this.skeleton.moduleId,
              deadLetterBindingId: `kafka.out::${plan.topic}::${eventName}`,
              deadLetterTargetId: aggregateId,
              deadLetterPayload: payload
            };
          }
        }

        const extractedKey =
          getPathValue(payload, plan.keyPath) ??
          (payload["entity"] && typeof payload["entity"] === "object"
            ? getPathValue(payload["entity"] as JsonObj, plan.keyPath)
            : undefined) ??
          aggregateId;
        const partitionKey =
          extractedKey !== undefined && extractedKey !== null && String(extractedKey).length > 0
            ? String(extractedKey)
            : aggregateId;

        const traceparent =
          this.observability?.currentTraceparentHeader() ??
          formatTraceparent(parseOrCreateTraceContext(undefined));
        const tenantVal =
          typeof payload["tenantId"] === "string"
            ? payload["tenantId"]
            : payload["entity"] &&
                typeof payload["entity"] === "object" &&
                typeof (payload["entity"] as JsonObj)["tenantId"] === "string"
              ? String((payload["entity"] as JsonObj)["tenantId"])
              : undefined;

        const headers: Record<string, string> = {
          ...plan.staticHeaders,
          "content-type": "application/json",
          "message-id": row.id,
          "idempotency-key": `${this.skeleton.moduleId}:${eventName}:${aggregateId}:v${aggregateVersion}`,
          "event-type": eventName,
          "source-module": this.skeleton.moduleId,
          "aggregate-id": aggregateId,
          "aggregate-version": String(aggregateVersion),
          "principal-subject": principalSubject,
          traceparent,
          ...(plan.messageModelId ? { "openapi-message-model": plan.messageModelId } : {}),
          ...(tenantVal ? { "tenant-id": tenantVal } : {})
        };

        const wireRecord: KafkaWireRecord = {
          topic: plan.topic,
          key: partitionKey,
          value: JSON.stringify(payload),
          headers,
          timestamp: row.createdAt
        };

        try {
          await this.producerTransport.sendBatch([wireRecord]);
          return { action: "COMPLETE" };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (nextAttempts >= this.maxAttempts) {
            return {
              action: "QUARANTINE",
              nextAttempts,
              errorCode: "KAFKA_PRODUCER_ERROR",
              errorMessage: errMsg,
              deadLetterModuleId: this.skeleton.moduleId,
              deadLetterBindingId: `kafka.out::${plan.topic}::${eventName}`,
              deadLetterTargetId: aggregateId,
              deadLetterPayload: payload
            };
          }
          return {
            action: "RETRY",
            nextAttempts,
            errorSummary: errMsg
          };
        }
      }
    );
  }
}

export type KafkaConsumeOutcome =
  | {
      readonly status: "PROCESSED";
      readonly subscriptionId: string;
      readonly result: Extract<ExecutionResult, { ok: true }>;
    }
  | { readonly status: "DUPLICATE_SKIPPED"; readonly subscriptionId: string }
  | {
      readonly status: "DEAD_LETTERED";
      readonly subscriptionId: string;
      readonly deadLetterTopic: string;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

/**
 * Driving Inbound Kafka Consumer Adapter:
 * Consumes Kafka topics declared under `inbound.messageBindings` / `inbound.eventBindings`,
 * validates messages against their compiled OpenAPI 3.1 Message Schema, deduplicates at-least-once
 * deliveries via `usm_processed_events`, hydrates W3C `traceparent` + `tenant-id` into ALS,
 * dispatches `1:1 + Delta` commands into `SkeletonMachine`, broadcasts SSE live-push updates,
 * and routes poison messages to `<topic>.DLT` + `usm_dead_letters` without stalling partitions.
 */
export interface ReplicaPartitionWatermarkProgress {
  readonly topic: string;
  readonly partition: number;
  readonly targetEndOffset: number;
  currentNextOffset: number;
}

export class GenericOpenApiKafkaConsumerAdapter {
  private readonly consumerPlansByTopic = new Map<string, CompiledKafkaInboundPlan[]>();
  private readonly requiredBootstrapTopics = new Set<string>();
  private readonly pendingBootstrapWatermarks = new Map<string, ReplicaPartitionWatermarkProgress>();
  private consumerStarted = false;
  private readonly ledger: OperationalLedgerPort;
  private readonly portTarget: SkeletonMachine | InstrumentedMachineDecorator;
  private readonly defaultConsumerGroup: string;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly dltProducer?: KafkaProducerTransportPort;
  private readonly observability?: UsmObservabilityHub;
  private readonly sseHub?: UsmSseLivePushHub;
  private readonly activeHandles: KafkaSubscriptionHandle[] = [];

  constructor(
    private readonly machine: SkeletonMachine,
    dbOrLedger: DatabaseSync | OperationalLedgerPort,
    private readonly contextAdapter: NodeBackendContextAdapter,
    options?: {
      readonly consumerGroup?: string;
      readonly maxAttempts?: number;
      readonly retryBaseDelayMs?: number;
      readonly dltProducer?: KafkaProducerTransportPort;
      readonly observability?: UsmObservabilityHub;
      readonly sseHub?: UsmSseLivePushHub;
    }
  ) {
    this.ledger = toOperationalLedger(dbOrLedger);
    this.defaultConsumerGroup =
      options?.consumerGroup ?? `${machine.skeleton.moduleId}-cg`;
    this.maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
    this.retryBaseDelayMs = Math.max(0, options?.retryBaseDelayMs ?? 15);
    this.dltProducer = options?.dltProducer;
    this.observability = options?.observability;
    this.sseHub = options?.sseHub;
    this.portTarget = options?.observability
      ? new InstrumentedMachineDecorator(
          machine.skeleton.moduleId,
          machine,
          options.observability
        )
      : machine;

    for (const plan of machine.skeleton.adapterPlans.kafkaConsumers ?? []) {
      const list = this.consumerPlansByTopic.get(plan.topic) ?? [];
      list.push(plan);
      this.consumerPlansByTopic.set(plan.topic, list);
      if (plan.isReplicaBootstrapRequired) {
        this.requiredBootstrapTopics.add(plan.topic);
      }
    }
  }

  getReplicaReadinessStatus(): {
    readonly ready: boolean;
    readonly requiredTopics: readonly string[];
    readonly laggingPartitions: readonly Readonly<ReplicaPartitionWatermarkProgress>[];
    readonly detail: string;
  } {
    if (this.requiredBootstrapTopics.size === 0) {
      return {
        ready: true,
        requiredTopics: [],
        laggingPartitions: [],
        detail: "No master-data replica bootstrap topics required"
      };
    }
    if (!this.consumerStarted) {
      return {
        ready: false,
        requiredTopics: [...this.requiredBootstrapTopics],
        laggingPartitions: [],
        detail: `Waiting for Kafka master-data consumer start (${[...this.requiredBootstrapTopics].join(", ")})`
      };
    }
    const lagging = [...this.pendingBootstrapWatermarks.values()].map((w) => ({ ...w }));
    if (lagging.length > 0) {
      const summary = lagging
        .map((w) => `${w.topic}[p${w.partition} ${w.currentNextOffset}/${w.targetEndOffset}]`)
        .join(", ");
      return {
        ready: false,
        requiredTopics: [...this.requiredBootstrapTopics],
        laggingPartitions: lagging,
        detail: `Catching up master-data high-watermarks: ${summary}`
      };
    }
    return {
      ready: true,
      requiredTopics: [...this.requiredBootstrapTopics],
      laggingPartitions: [],
      detail: "All master-data replicas caught up to boot high-watermark"
    };
  }

  createReadinessProbe(probeName = "kafka-masterdata-replicas"): ReadinessProbe {
    return (): ReadinessCheckResult => {
      const st = this.getReplicaReadinessStatus();
      return {
        name: probeName,
        ready: st.ready,
        detail: st.detail
      };
    };
  }

  async start(consumerTransport: KafkaConsumerTransportPort): Promise<void> {
    const topicsByGroup = new Map<string, string[]>();
    const groupByRequiredTopic = new Map<string, string>();
    for (const [topic, plans] of this.consumerPlansByTopic.entries()) {
      for (const p of plans) {
        const group = p.consumerGroup ?? this.defaultConsumerGroup;
        const arr = topicsByGroup.get(group) ?? [];
        if (!arr.includes(topic)) arr.push(topic);
        topicsByGroup.set(group, arr);
        if (p.isReplicaBootstrapRequired && !groupByRequiredTopic.has(topic)) {
          groupByRequiredTopic.set(topic, group);
        }
      }
    }

    this.pendingBootstrapWatermarks.clear();
    if (this.requiredBootstrapTopics.size > 0 && consumerTransport.getEndOffsets) {
      const endOffsets = await consumerTransport.getEndOffsets([...this.requiredBootstrapTopics]);
      const committedByGroup = new Map<
        string,
        Readonly<Record<string, Readonly<Record<number, number>>>>
      >();
      if (consumerTransport.getCommittedOffsets) {
        const distinctGroups = new Set<string>();
        for (const topic of this.requiredBootstrapTopics) {
          distinctGroups.add(groupByRequiredTopic.get(topic) ?? this.defaultConsumerGroup);
        }
        for (const grp of distinctGroups) {
          committedByGroup.set(
            grp,
            await consumerTransport.getCommittedOffsets(grp, [...this.requiredBootstrapTopics])
          );
        }
      }

      for (const topic of this.requiredBootstrapTopics) {
        const partMap = endOffsets[topic] ?? {};
        const group = groupByRequiredTopic.get(topic) ?? this.defaultConsumerGroup;
        const asyncCommittedForTopic = committedByGroup.get(group)?.[topic];
        for (const [partStr, targetEnd] of Object.entries(partMap)) {
          const partition = Number(partStr);
          const endNum = Number(targetEnd);
          const committed =
            asyncCommittedForTopic?.[partition] ??
            consumerTransport.committedOffset?.(group, topic, partition) ??
            0;
          if (endNum > committed) {
            this.pendingBootstrapWatermarks.set(`${topic}:${partition}`, {
              topic,
              partition,
              targetEndOffset: endNum,
              currentNextOffset: committed
            });
          }
        }
      }
      this.consumerStarted = true;
    }

    for (const [group, topics] of topicsByGroup.entries()) {
      const handle = await consumerTransport.subscribe(topics, group, async (rec) => {
        await this.processRecord(rec);
      });
      this.activeHandles.push(handle);
    }

    this.consumerStarted = true;
  }

  async stop(): Promise<void> {
    for (const h of this.activeHandles.splice(0)) {
      await h.stop();
    }
  }

  async processRecord(record: KafkaDeliveredRecord): Promise<readonly KafkaConsumeOutcome[]> {
    const plans = this.consumerPlansByTopic.get(record.topic) ?? [];
    const outcomes: KafkaConsumeOutcome[] = [];
    try {
      for (const plan of plans) {
        outcomes.push(await this.processRecordForPlan(record, plan));
      }
    } finally {
      const wmKey = `${record.topic}:${record.partition}`;
      const wm = this.pendingBootstrapWatermarks.get(wmKey);
      if (wm) {
        const nextOff = Number(record.offset) + 1;
        if (Number.isFinite(nextOff) && nextOff > wm.currentNextOffset) {
          wm.currentNextOffset = nextOff;
        }
        if (wm.currentNextOffset >= wm.targetEndOffset) {
          this.pendingBootstrapWatermarks.delete(wmKey);
        }
      }
    }
    return outcomes;
  }

  private async processRecordForPlan(
    record: KafkaDeliveredRecord,
    plan: CompiledKafkaInboundPlan
  ): Promise<KafkaConsumeOutcome> {
    const moduleId = this.machine.skeleton.moduleId;
    const messageUid =
      record.headers["message-id"] ||
      record.headers["idempotency-key"] ||
      `${record.topic}:${record.partition}:${record.offset}`;
    const dedupKey = `kafka::${messageUid}::${moduleId}::${plan.bindingId}`;

    // 1. Effectively-Once Consumer Deduplication
    const already = await this.ledger.hasProcessedEvent(dedupKey);
    if (already) {
      return { status: "DUPLICATE_SKIPPED", subscriptionId: plan.subscriptionId };
    }

    // 1b. Kafka Compacted-Topic Tombstone Handling (empty / null payload deletes retired replica row!)
    const trimmedWire = record.value.trim();
    if (plan.tombstoneBindingId && (trimmedWire === "" || trimmedWire === "null")) {
      const tombstoneId = record.key?.trim() ?? "";
      if (!tombstoneId) {
        return this.routeToDeadLetter(
          record,
          plan,
          undefined,
          "MISSING_TOMBSTONE_KEY",
          `Kafka tombstone on '${record.topic}' requires a non-empty record key`,
          1
        );
      }

      const tenantId = record.headers["tenant-id"] || undefined;
      const principal: PrincipalContext = {
        subject: `system:kafka-tombstone:${record.topic}`,
        roles: ["SYSTEM_KAFKA", "SYSTEM_EVENT"],
        ...(tenantId ? { tenantId } : {}),
        claims: tenantId ? { tenantId } : {}
      };

      const delRes = await this.contextAdapter.runWithPrincipal(principal, () =>
        this.portTarget.dispatch({
          bindingId: plan.tombstoneBindingId!,
          targetId: tombstoneId,
          payload: {}
        })
      );

      if (!delRes.ok) {
        return this.routeToDeadLetter(
          record,
          plan,
          undefined,
          delRes.code,
          delRes.message,
          1
        );
      }

      await this.ledger.recordProcessedEvent({
        dedupKey,
        outboxId: messageUid,
        targetModule: moduleId,
        bindingId: plan.tombstoneBindingId,
        processedAt: new Date().toISOString()
      });

      return {
        status: "PROCESSED",
        subscriptionId: plan.subscriptionId,
        result: delRes
      };
    }

    // 2. JSON Parse & OpenAPI 3.1 Message Contract Gate (Immediate DLT on malformed wire contract!)
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(record.value);
    } catch (err) {
      return this.routeToDeadLetter(
        record,
        plan,
        undefined,
        "INVALID_KAFKA_JSON",
        `Malformed JSON on topic '${record.topic}': ${err instanceof Error ? err.message : String(err)}`,
        1
      );
    }

    if (plan.messageModelId) {
      const modelPlan = this.machine.skeleton.models[plan.messageModelId];
      const violations = validateOpenApiMessagePayload(parsedPayload, modelPlan);
      if (violations.length > 0) {
        return this.routeToDeadLetter(
          record,
          plan,
          parsedPayload as JsonObj,
          "OPENAPI_MESSAGE_VALIDATION_FAILED",
          `Kafka message on '${record.topic}' violated OpenAPI schema '${plan.messageModelId}': ${violations
            .map((v) => v.errorKey)
            .join(", ")}`,
          1
        );
      }
    }

    if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
      return this.routeToDeadLetter(
        record,
        plan,
        undefined,
        "INVALID_KAFKA_JSON_OBJECT",
        `Kafka message value on '${record.topic}' must be a JSON object`,
        1
      );
    }

    const rawObj = parsedPayload as JsonObj;
    const entityPart =
      rawObj["entity"] && typeof rawObj["entity"] === "object" && !Array.isArray(rawObj["entity"])
        ? (rawObj["entity"] as JsonObj)
        : {};
    const mergedPayload: JsonObj = {
      ...entityPart,
      ...rawObj
    };

    const targetId =
      plan.targetIdPath === "$key"
        ? record.key ?? undefined
        : plan.targetIdPath
          ? String(getPathValue(mergedPayload, plan.targetIdPath) ?? record.key ?? "") || undefined
          : undefined;

    const tenantId =
      record.headers["tenant-id"] ||
      (typeof mergedPayload["tenantId"] === "string" ? mergedPayload["tenantId"] : undefined);

    const principal: PrincipalContext = {
      subject:
        record.headers["principal-subject"] ||
        `system:kafka:${record.topic}:${plan.subscriptionId}`,
      roles: ["SYSTEM_KAFKA", "SYSTEM_EVENT"],
      ...(tenantId ? { tenantId } : {}),
      claims: tenantId ? { tenantId } : {}
    };

    const traceCtx = parseOrCreateTraceContext(record.headers["traceparent"]);

    // 3. Dispatch with bounded backoff retries before routing to DLT
    let lastCode = "KAFKA_DISPATCH_FAILED";
    let lastMsg = "Unknown dispatch failure";

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const dispatchRes = await this.contextAdapter.runWithPrincipal(principal, () =>
          this.observability
            ? this.observability.runWithTrace(traceCtx, () =>
                this.portTarget.dispatch({
                  bindingId: plan.bindingId,
                  targetId,
                  payload: mergedPayload
                })
              )
            : this.portTarget.dispatch({
                bindingId: plan.bindingId,
                targetId,
                payload: mergedPayload
              })
        );

        if (dispatchRes.ok) {
          const nowIso = new Date().toISOString();
          await this.ledger.recordProcessedEvent({
            dedupKey,
            outboxId: messageUid,
            targetModule: moduleId,
            bindingId: plan.bindingId,
            processedAt: nowIso
          });

          if (this.sseHub) {
            const binding = this.machine.skeleton.bindings[plan.bindingId];
            const machinePlan = binding
              ? this.machine.skeleton.machines[binding.machineId]
              : undefined;
            const stateField = machinePlan?.stateField;
            const nextState =
              stateField && typeof dispatchRes.data[stateField] === "string"
                ? String(dispatchRes.data[stateField])
                : undefined;

            this.sseHub.broadcastMutation({
              moduleId,
              bindingId: plan.bindingId,
              modelId: binding?.modelId ?? "",
              aggregateId: dispatchRes.id,
              version: dispatchRes.version,
              state: nextState,
              source: "kafka"
            });
          }

          return {
            status: "PROCESSED",
            subscriptionId: plan.subscriptionId,
            result: dispatchRes
          };
        }

        lastCode = dispatchRes.code;
        lastMsg = dispatchRes.message;
      } catch (err) {
        lastCode = "ADAPTER_EXCEPTION";
        lastMsg = err instanceof Error ? err.message : String(err);
      }

      if (attempt < this.maxAttempts && this.retryBaseDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.retryBaseDelayMs * 2 ** (attempt - 1)));
      }
    }

    return this.routeToDeadLetter(record, plan, mergedPayload, lastCode, lastMsg, this.maxAttempts);
  }

  private async routeToDeadLetter(
    record: KafkaDeliveredRecord,
    plan: CompiledKafkaInboundPlan,
    parsedPayload: JsonObj | undefined,
    errorCode: string,
    errorMessage: string,
    attempts: number
  ): Promise<KafkaConsumeOutcome> {
    const nowIso = new Date().toISOString();
    const targetId =
      plan.targetIdPath === "$key"
        ? record.key ?? undefined
        : plan.targetIdPath && parsedPayload
          ? String(getPathValue(parsedPayload, plan.targetIdPath) ?? "") || undefined
          : undefined;

    await this.ledger.insertDeadLetter({
      sourceKind: "kafka",
      sourceId: `${record.topic}:${record.partition}:${record.offset}`,
      moduleId: this.machine.skeleton.moduleId,
      bindingId: plan.bindingId,
      targetId,
      payload: parsedPayload ?? { rawValue: record.value },
      errorCode,
      errorMessage,
      attempts,
      quarantinedAt: nowIso
    });

    if (this.dltProducer) {
      await this.dltProducer.sendBatch([
        {
          topic: plan.deadLetterTopic,
          key: record.key,
          value: record.value,
          headers: {
            ...record.headers,
            "x-dlt-error-code": errorCode,
            "x-dlt-error-message": errorMessage,
            "x-dlt-original-topic": record.topic,
            "x-dlt-original-partition": String(record.partition),
            "x-dlt-original-offset": record.offset,
            "x-dlt-consumer-module": this.machine.skeleton.moduleId,
            "x-dlt-subscription-id": plan.subscriptionId,
            "x-dlt-quarantined-at": nowIso
          },
          timestamp: nowIso
        }
      ]);
    }

    return {
      status: "DEAD_LETTERED",
      subscriptionId: plan.subscriptionId,
      deadLetterTopic: plan.deadLetterTopic,
      errorCode,
      errorMessage
    };
  }
}
