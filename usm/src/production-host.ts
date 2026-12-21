import type {
  BlobClaimCheckPort,
  BlobClaimReference
} from "./adapters/backend/blob-claim-check.js";
import type { UsmEventAndTimerOrchestrator } from "./adapters/backend/event-and-timer-worker.js";
import type { ReadinessProbe, UsmObservabilityHub } from "./adapters/backend/observability.js";
import type { OidcJwksVerifier } from "./adapters/backend/oidc-jwks-security.js";
import {
  GenericOpenApiHttpAdapter,
  type CorsPolicyOptions,
  type IdempotencyStorePort
} from "./adapters/backend/openapi-http-server.js";
import type {
  GenericOpenApiKafkaConsumerAdapter,
  GenericOpenApiKafkaOutboxProducerAdapter,
  KafkaConsumerTransportPort
} from "./adapters/backend/openapi-kafka-adapter.js";
import type { NodeBackendContextAdapter } from "./adapters/backend/runtime-context.js";
import type { UsmSseLivePushHub } from "./adapters/backend/sse-live-push.js";
import type { SkeletonMachine } from "./kernel/skeleton-machine.js";

export type ProductionSecurityMode = "oidc" | "explicit-insecure-local-dev";

export class ProductionBootSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductionBootSecurityError";
  }
}

export interface UsmProductionHostOptions {
  readonly machine: SkeletonMachine;
  readonly contextAdapter: NodeBackendContextAdapter;
  readonly securityMode?: ProductionSecurityMode;
  readonly oidcVerifier?: OidcJwksVerifier;
  readonly observability?: UsmObservabilityHub;
  readonly readinessProbes?: readonly ReadinessProbe[];
  readonly blobStore?: BlobClaimCheckPort;
  readonly onDocumentStaged?: (
    ref: BlobClaimReference,
    bytes: Uint8Array,
    principal: import("./kernel/ports.js").PrincipalContext
  ) => Promise<void> | void;
  readonly idempotencyStore?: IdempotencyStorePort;
  readonly sseHub?: UsmSseLivePushHub;
  readonly cors?: CorsPolicyOptions;
  readonly maxBodyBytes?: number;
  readonly orchestrator?: UsmEventAndTimerOrchestrator;
  readonly kafkaProducer?: GenericOpenApiKafkaOutboxProducerAdapter;
  readonly kafkaConsumer?: {
    readonly adapter: GenericOpenApiKafkaConsumerAdapter;
    readonly transport: KafkaConsumerTransportPort;
  };
  readonly backgroundWorkerIntervalMs?: number;
  readonly retentionMaxAgeMs?: number;
  readonly onCloseResources?: () => Promise<void> | void;
  readonly onShutdownPhase?: (phase: string) => void;
}

/**
 * Production Container Host for USM Backend Microservices.
 *
 * Guarantees:
 * 1. Fail-Closed Authentication Boot: refuses to start without `oidcVerifier` unless
 *    `securityMode: "explicit-insecure-local-dev"` is explicitly opted into.
 * 2. Managed Background Worker Loop: coordinates SLA timers, Outbox/Kafka relay,
 *    and operational table TTL retention pruning without overlapping ticks.
 * 3. Ordered 5-Phase SIGTERM / SIGINT Graceful Shutdown Choreography:
 *    Phase 1: Flip `/readyz` to `503 DRAINING` (`markDraining`)
 *    Phase 2: Stop Kafka consumers & background timer/outbox loop (await in-flight tick)
 *    Phase 3: Drain in-flight HTTP requests (`drainAndClose`)
 *    Phase 4: Final Outbox flush so committed HTTP writes are published before exit
 *    Phase 5: Close DB connection pool / external resources (`onCloseResources`)
 */
export class UsmProductionHost {
  public readonly httpAdapter: GenericOpenApiHttpAdapter;
  private pollTimer?: ReturnType<typeof setInterval>;
  private activeBackgroundTick?: Promise<void>;
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;
  private signalCleanup?: () => void;

  constructor(private readonly options: UsmProductionHostOptions) {
    const mode = options.securityMode ?? "oidc";
    if (mode === "oidc" && !options.oidcVerifier) {
      throw new ProductionBootSecurityError(
        `FAIL_CLOSED_AUTH_MISSING: Production host for module '${options.machine.skeleton.moduleId}' requires an OidcJwksVerifier (or explicit securityMode: 'explicit-insecure-local-dev')`
      );
    }

    const combinedReadinessProbes: ReadinessProbe[] = [
      ...(options.readinessProbes ?? []),
      ...(options.kafkaConsumer ? [options.kafkaConsumer.adapter.createReadinessProbe()] : [])
    ];

    this.httpAdapter = new GenericOpenApiHttpAdapter(
      options.machine,
      options.contextAdapter,
      {
        oidcVerifier: mode === "oidc" ? options.oidcVerifier : undefined,
        observability: options.observability,
        readinessProbes: combinedReadinessProbes,
        blobStore: options.blobStore,
        onDocumentStaged: options.onDocumentStaged,
        idempotencyStore: options.idempotencyStore,
        sseHub: options.sseHub,
        cors: options.cors,
        maxBodyBytes: options.maxBodyBytes
      }
    );
  }

  async start(
    port = 8080,
    host = "127.0.0.1"
  ): Promise<{ readonly port: number; readonly baseUrl: string }> {
    if (this.options.kafkaConsumer) {
      await this.options.kafkaConsumer.adapter.start(this.options.kafkaConsumer.transport);
    }

    const intervalMs = this.options.backgroundWorkerIntervalMs ?? 0;
    if (intervalMs > 0 && (this.options.orchestrator || this.options.kafkaProducer)) {
      this.pollTimer = setInterval(() => {
        if (!this.shuttingDown && !this.activeBackgroundTick) {
          this.activeBackgroundTick = this.runBackgroundTick().finally(() => {
            this.activeBackgroundTick = undefined;
          });
        }
      }, intervalMs);
      this.pollTimer.unref?.();
    }

    return this.httpAdapter.listen(port, host);
  }

  async runBackgroundTick(nowDate = new Date()): Promise<void> {
    const nowIso = nowDate.toISOString();
    if (this.options.kafkaProducer) {
      await this.options.kafkaProducer.publishPendingOutbox(nowIso);
    }
    if (this.options.orchestrator) {
      await this.options.orchestrator.processDueTimers(nowIso);
      await this.options.orchestrator.relayOutboxEvents(nowIso);
      if (this.options.retentionMaxAgeMs && this.options.retentionMaxAgeMs > 0) {
        const cutoffIso = new Date(nowDate.getTime() - this.options.retentionMaxAgeMs).toISOString();
        await this.options.orchestrator.pruneOperationalHistory(cutoffIso);
      }
    }
  }

  installSignalHandlers(timeoutMs = 10_000): void {
    if (this.signalCleanup) return;
    const onSig = () => {
      void this.gracefulShutdown(timeoutMs);
    };
    process.once("SIGTERM", onSig);
    process.once("SIGINT", onSig);
    this.signalCleanup = () => {
      process.off("SIGTERM", onSig);
      process.off("SIGINT", onSig);
    };
  }

  async gracefulShutdown(timeoutMs = 10_000): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async () => {
      this.shuttingDown = true;
      this.signalCleanup?.();
      this.signalCleanup = undefined;

      // Phase 1: Flip Readiness Probe to 503 DRAINING so Kubernetes stops routing new traffic
      this.options.onShutdownPhase?.("1:readiness-draining");
      this.httpAdapter.markDraining();

      // Phase 2: Stop background pollers & Kafka consumers and await any in-flight tick
      this.options.onShutdownPhase?.("2:stop-consumers-and-pollers");
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
      }
      if (this.options.kafkaConsumer) {
        await this.options.kafkaConsumer.adapter.stop();
      }
      if (this.activeBackgroundTick) {
        await this.activeBackgroundTick;
      }

      // Phase 3: Drain in-flight HTTP requests & close HTTP listener
      this.options.onShutdownPhase?.("3:http-drain-and-close");
      await this.httpAdapter.drainAndClose(timeoutMs);

      // Phase 4: Final Outbox flush so mutations committed during HTTP drain are published
      this.options.onShutdownPhase?.("4:final-outbox-flush");
      const flushIso = new Date().toISOString();
      if (this.options.kafkaProducer) {
        await this.options.kafkaProducer.publishPendingOutbox(flushIso);
      }
      if (this.options.orchestrator) {
        await this.options.orchestrator.relayOutboxEvents(flushIso);
      }

      // Phase 5: Close DB connection pool / external handles
      this.options.onShutdownPhase?.("5:close-resources");
      if (this.options.onCloseResources) {
        await this.options.onCloseResources();
      }
    })();

    return this.shutdownPromise;
  }
}
