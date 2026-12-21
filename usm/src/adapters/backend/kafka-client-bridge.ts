import type {
  KafkaConsumerTransportPort,
  KafkaDeliveredRecord,
  KafkaProducerTransportPort,
  KafkaSubscriptionHandle,
  KafkaWireRecord
} from "./openapi-kafka-adapter.js";

/**
 * Structural driver interfaces compatible out-of-the-box with both:
 *  - `kafkajs` (`new Kafka({ clientId, brokers, ssl, sasl })`)
 *  - `@confluentinc/kafka-javascript` (`new KafkaJS.Kafka({ ... })`)
 *
 * Keeps `@portloom/usm-runtime` at 0 external transport dependencies while giving
 * Kubernetes deployments a turnkey production wire bridge with manual offset commits
 * and Cold-Start High-Watermark readiness discovery.
 */
export interface KafkaJsProducerRecordMeta {
  readonly topicName?: string;
  readonly partition: number;
  readonly baseOffset?: string;
  readonly errorCode?: number;
}

export interface KafkaJsProducerLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(record: {
    readonly topic: string;
    readonly messages: readonly {
      readonly key: string | null;
      readonly value: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly timestamp?: string;
    }[];
  }): Promise<readonly KafkaJsProducerRecordMeta[] | void>;
  sendBatch?(batch: {
    readonly topicMessages: readonly {
      readonly topic: string;
      readonly messages: readonly {
        readonly key: string | null;
        readonly value: string;
        readonly headers?: Readonly<Record<string, string>>;
        readonly timestamp?: string;
      }[];
    }[];
  }): Promise<readonly KafkaJsProducerRecordMeta[] | void>;
}

export interface KafkaJsIncomingMessage {
  readonly key: Buffer | Uint8Array | string | null;
  readonly value: Buffer | Uint8Array | string | null;
  readonly headers?: Readonly<
    Record<string, Buffer | Uint8Array | string | readonly (Buffer | Uint8Array | string)[] | undefined>
  >;
  readonly timestamp?: string;
  readonly offset: string;
}

export interface KafkaJsConsumerLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(subscription: {
    readonly topics: readonly string[];
    readonly fromBeginning?: boolean;
  }): Promise<void>;
  run(config: {
    readonly autoCommit?: boolean;
    readonly eachMessage: (payload: {
      readonly topic: string;
      readonly partition: number;
      readonly message: KafkaJsIncomingMessage;
      readonly heartbeat?: () => Promise<void>;
    }) => Promise<void>;
  }): Promise<void>;
  commitOffsets(
    topicPartitions: readonly {
      readonly topic: string;
      readonly partition: number;
      readonly offset: string;
    }[]
  ): Promise<void>;
}

export interface KafkaJsAdminLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  fetchTopicOffsets(topic: string): Promise<
    readonly {
      readonly partition: number;
      readonly offset: string;
      readonly high?: string;
      readonly low?: string;
    }[]
  >;
  fetchOffsets?(options: {
    readonly groupId: string;
    readonly topics?: readonly string[];
  }): Promise<
    readonly {
      readonly topic: string;
      readonly partitions: readonly {
        readonly partition: number;
        readonly offset: string;
      }[];
    }[]
  >;
}

export interface KafkaJsClientLike {
  producer(config?: Record<string, unknown>): KafkaJsProducerLike;
  consumer(config: { readonly groupId: string; readonly [k: string]: unknown }): KafkaJsConsumerLike;
  admin?(config?: Record<string, unknown>): KafkaJsAdminLike;
}

export interface KafkaClientBridgeOptions {
  /** Read from offset 0 when a consumer group has no prior committed offset (defaults to `true` — required for compacted master-data topics) */
  readonly fromBeginning?: boolean;
  /** Optional driver-specific producer options (e.g. `{ idempotent: true }`) */
  readonly producerConfig?: Readonly<Record<string, unknown>>;
  /** Optional driver-specific consumer options (e.g. `{ sessionTimeout: 30000 }`) */
  readonly consumerConfig?: Readonly<Record<string, unknown>>;
}

function decodeKafkaBuffer(raw: Buffer | Uint8Array | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") return raw;
  return Buffer.from(raw).toString("utf8");
}

function normalizeKafkaHeaders(
  rawHeaders: KafkaJsIncomingMessage["headers"]
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawHeaders) return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      const last = v[v.length - 1];
      const decoded = decodeKafkaBuffer(last as Buffer | Uint8Array | string | undefined);
      if (decoded !== null) out[k] = decoded;
    } else {
      const decoded = decodeKafkaBuffer(v as Buffer | Uint8Array | string);
      if (decoded !== null) out[k] = decoded;
    }
  }
  return out;
}

/**
 * Production Wire Bridge adapting a real `kafkajs` or `@confluentinc/kafka-javascript`
 * `Kafka` client instance to USM's `KafkaProducerTransportPort` & `KafkaConsumerTransportPort`.
 *
 * Guarantees:
 * 1. Lazy single-flight producer connection with multi-topic `sendBatch` grouping.
 * 2. Strict `autoCommit: false` consumer execution — offsets (`offset + 1`) are committed
 *    to the Kafka cluster ONLY after USM's transactional handler/ledger resolves cleanly.
 * 3. Broker High-Watermark discovery (`getEndOffsets`) via `admin().fetchTopicOffsets(topic)`
 *    so `createKafkaReplicaHighWatermarkProbe` gates `/readyz` on real compacted topics.
 */
export class KafkaJsTransportBridgeAdapter
  implements KafkaProducerTransportPort, KafkaConsumerTransportPort
{
  private producerInstance: KafkaJsProducerLike | null = null;
  private producerConnectPromise: Promise<KafkaJsProducerLike> | null = null;
  private readonly activeConsumers = new Set<KafkaJsConsumerLike>();
  private readonly committedByGroupTopicPart = new Map<string, number>();

  constructor(
    private readonly kafkaClient: KafkaJsClientLike,
    private readonly options?: KafkaClientBridgeOptions
  ) {}

  async sendBatch(records: readonly KafkaWireRecord[]): Promise<readonly KafkaDeliveredRecord[]> {
    if (records.length === 0) return [];
    const producer = await this.ensureProducer();

    const byTopic = new Map<string, KafkaWireRecord[]>();
    for (const rec of records) {
      let bucket = byTopic.get(rec.topic);
      if (!bucket) {
        bucket = [];
        byTopic.set(rec.topic, bucket);
      }
      bucket.push(rec);
    }

    const delivered: KafkaDeliveredRecord[] = [];

    if (producer.sendBatch && byTopic.size > 1) {
      const topicMessages = [...byTopic.entries()].map(([topic, msgs]) => ({
        topic,
        messages: msgs.map((m) => ({
          key: m.key,
          value: m.value,
          headers: { ...m.headers },
          ...(m.timestamp ? { timestamp: String(Date.parse(m.timestamp) || m.timestamp) } : {})
        }))
      }));
      const metas = (await producer.sendBatch({ topicMessages })) ?? [];
      let idx = 0;
      for (const [, msgs] of byTopic.entries()) {
        const meta = metas[idx];
        for (let i = 0; i < msgs.length; i++) {
          const src = msgs[i]!;
          const base = meta?.baseOffset ? Number(meta.baseOffset) + i : i;
          delivered.push({
            ...src,
            partition: meta?.partition ?? 0,
            offset: String(base),
            timestamp: src.timestamp ?? new Date().toISOString()
          });
        }
        idx += 1;
      }
      return delivered;
    }

    for (const [topic, msgs] of byTopic.entries()) {
      const metas =
        (await producer.send({
          topic,
          messages: msgs.map((m) => ({
            key: m.key,
            value: m.value,
            headers: { ...m.headers },
            ...(m.timestamp ? { timestamp: String(Date.parse(m.timestamp) || m.timestamp) } : {})
          }))
        })) ?? [];
      const firstMeta = metas[0];
      for (let i = 0; i < msgs.length; i++) {
        const src = msgs[i]!;
        const base = firstMeta?.baseOffset ? Number(firstMeta.baseOffset) + i : i;
        delivered.push({
          ...src,
          partition: firstMeta?.partition ?? 0,
          offset: String(base),
          timestamp: src.timestamp ?? new Date().toISOString()
        });
      }
    }

    return delivered;
  }

  async subscribe(
    topics: readonly string[],
    consumerGroup: string,
    onRecord: (record: KafkaDeliveredRecord) => Promise<void>
  ): Promise<KafkaSubscriptionHandle> {
    const uniqueTopics = [...new Set(topics)];
    const consumer = this.kafkaClient.consumer({
      ...(this.options?.consumerConfig ?? {}),
      groupId: consumerGroup
    });
    await consumer.connect();
    this.activeConsumers.add(consumer);

    await consumer.subscribe({
      topics: uniqueTopics,
      fromBeginning: this.options?.fromBeginning ?? true
    });

    await consumer.run({
      autoCommit: false,
      eachMessage: async ({ topic, partition, message, heartbeat }) => {
        // Tombstone records (null value on compacted topics) map to "" as expected by GenericOpenApiKafkaConsumerAdapter
        const decodedVal = decodeKafkaBuffer(message.value) ?? "";
        const tsRaw = message.timestamp;
        const isoTs =
          tsRaw && /^\d+$/.test(tsRaw)
            ? new Date(Number(tsRaw)).toISOString()
            : tsRaw || new Date().toISOString();

        const delivered: KafkaDeliveredRecord = {
          topic,
          partition,
          offset: message.offset,
          key: decodeKafkaBuffer(message.key),
          value: decodedVal,
          headers: normalizeKafkaHeaders(message.headers),
          timestamp: isoTs
        };

        await onRecord(delivered);

        const nextOffsetBig = BigInt(message.offset) + 1n;
        const nextOffsetStr = nextOffsetBig.toString();
        await consumer.commitOffsets([{ topic, partition, offset: nextOffsetStr }]);
        this.committedByGroupTopicPart.set(
          `${consumerGroup}::${topic}::${partition}`,
          Number(nextOffsetBig)
        );

        if (heartbeat) {
          await heartbeat();
        }
      }
    });

    return {
      stop: async () => {
        if (this.activeConsumers.delete(consumer)) {
          await consumer.disconnect();
        }
      }
    };
  }

  async getEndOffsets(
    topics: readonly string[]
  ): Promise<Readonly<Record<string, Readonly<Record<number, number>>>>> {
    if (!this.kafkaClient.admin) {
      throw new Error(
        "KafkaJsClientLike.admin() is required to query topic high-watermarks for readiness probes"
      );
    }
    const admin = this.kafkaClient.admin();
    await admin.connect();
    try {
      const out: Record<string, Record<number, number>> = {};
      for (const topic of new Set(topics)) {
        const partOffsets = await admin.fetchTopicOffsets(topic);
        const byPart: Record<number, number> = {};
        for (const p of partOffsets) {
          const hw = p.high ?? p.offset;
          byPart[p.partition] = Math.max(0, Number(hw));
        }
        out[topic] = byPart;
      }
      return out;
    } finally {
      await admin.disconnect();
    }
  }

  async getCommittedOffsets(
    consumerGroup: string,
    topics: readonly string[]
  ): Promise<Readonly<Record<string, Readonly<Record<number, number>>>>> {
    if (!this.kafkaClient.admin) return {};
    const admin = this.kafkaClient.admin();
    if (!admin.fetchOffsets) return {};
    await admin.connect();
    try {
      const uniqueTopics = [...new Set(topics)];
      const fetched = await admin.fetchOffsets({
        groupId: consumerGroup,
        topics: uniqueTopics
      });
      const out: Record<string, Record<number, number>> = {};
      for (const item of fetched) {
        const byPart: Record<number, number> = {};
        for (const p of item.partitions) {
          const parsed = Number(p.offset);
          const committed = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
          byPart[p.partition] = committed;
          this.committedByGroupTopicPart.set(
            `${consumerGroup}::${item.topic}::${p.partition}`,
            committed
          );
        }
        out[item.topic] = byPart;
      }
      return out;
    } finally {
      await admin.disconnect();
    }
  }

  committedOffset(consumerGroup: string, topic: string, partition: number): number {
    return this.committedByGroupTopicPart.get(`${consumerGroup}::${topic}::${partition}`) ?? 0;
  }

  async close(): Promise<void> {
    for (const c of [...this.activeConsumers]) {
      this.activeConsumers.delete(c);
      await c.disconnect();
    }
    if (this.producerInstance) {
      const p = this.producerInstance;
      this.producerInstance = null;
      this.producerConnectPromise = null;
      await p.disconnect();
    }
  }

  private async ensureProducer(): Promise<KafkaJsProducerLike> {
    if (this.producerInstance) return this.producerInstance;
    if (!this.producerConnectPromise) {
      this.producerConnectPromise = (async () => {
        const p = this.kafkaClient.producer({ ...(this.options?.producerConfig ?? {}) });
        await p.connect();
        this.producerInstance = p;
        return p;
      })();
    }
    return this.producerConnectPromise;
  }
}
