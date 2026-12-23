import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type {
  DispatchEnvelope,
  DispatchPort,
  ExecutionResult,
  HistoryResult,
  QueryPort,
  QueryResult,
  SearchCriteria,
  SearchResult
} from "../../kernel/ports.js";

export interface W3cTraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceFlags: string;
}

export interface StructuredTelemetryEvent {
  readonly timestamp: string;
  readonly level: "info" | "warn" | "error";
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly moduleId: string;
  readonly operationKind: "dispatch" | "read" | "search" | "history" | "http";
  readonly bindingId: string;
  readonly targetId?: string;
  readonly outcome: "OK" | "CREATED" | string;
  readonly durationMs: number;
}

export interface ReadinessCheckResult {
  readonly name: string;
  readonly ready: boolean;
  readonly detail?: string;
}

export type ReadinessProbe = () => Promise<ReadinessCheckResult> | ReadinessCheckResult;

const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

export function parseOrCreateTraceContext(headerValue?: string | string[]): W3cTraceContext {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw === "string") {
    const match = TRACEPARENT_REGEX.exec(raw.trim());
    if (match && match[1] !== "00000000000000000000000000000000") {
      return {
        traceId: match[1]!.toLowerCase(),
        parentSpanId: match[2]!.toLowerCase(),
        spanId: randomBytes(8).toString("hex"),
        traceFlags: match[3]!.toLowerCase()
      };
    }
  }
  return {
    traceId: randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    traceFlags: "01"
  };
}

export function createChildSpanContext(parent: W3cTraceContext): W3cTraceContext {
  return {
    traceId: parent.traceId,
    parentSpanId: parent.spanId,
    spanId: randomBytes(8).toString("hex"),
    traceFlags: parent.traceFlags
  };
}

export function formatTraceparent(ctx: W3cTraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags}`;
}

export interface RedMetricBucket {
  requestsTotal: number;
  errorsTotal: number;
  durationMsSum: number;
  durationMsMax: number;
}

export class UsmObservabilityHub {
  private readonly traceAls = new AsyncLocalStorage<W3cTraceContext>();
  private readonly redByBinding = new Map<string, RedMetricBucket>();
  private readonly errorCounts = new Map<string, number>();
  private readonly transitionCounts = new Map<string, number>();
  private readonly readinessProbes: ReadinessProbe[] = [];
  public readonly events: StructuredTelemetryEvent[] = [];

  constructor(
    private readonly options?: {
      readonly logSink?: (event: StructuredTelemetryEvent) => void;
      readonly maxBufferedEvents?: number;
    }
  ) {}

  addReadinessProbe(probe: ReadinessProbe): this {
    this.readinessProbes.push(probe);
    return this;
  }

  currentTrace(): W3cTraceContext | undefined {
    return this.traceAls.getStore();
  }

  currentTraceparentHeader(): string | undefined {
    const cur = this.traceAls.getStore();
    return cur ? formatTraceparent(createChildSpanContext(cur)) : undefined;
  }

  runWithTrace<T>(ctx: W3cTraceContext, fn: () => Promise<T>): Promise<T> {
    return this.traceAls.run(ctx, fn);
  }

  recordSpan(event: StructuredTelemetryEvent, stateTransitionKey?: string): void {
    const maxBuf = this.options?.maxBufferedEvents ?? 500;
    if (this.events.length >= maxBuf) {
      this.events.shift();
    }
    this.events.push(event);
    this.options?.logSink?.(event);

    const bucketKey = `${event.moduleId}::${event.bindingId}`;
    const bucket = this.redByBinding.get(bucketKey) ?? {
      requestsTotal: 0,
      errorsTotal: 0,
      durationMsSum: 0,
      durationMsMax: 0
    };
    bucket.requestsTotal += 1;
    const isErr = event.outcome !== "OK" && event.outcome !== "CREATED";
    if (isErr) {
      bucket.errorsTotal += 1;
      const eKey = `${event.moduleId}::${event.bindingId}::${event.outcome}`;
      this.errorCounts.set(eKey, (this.errorCounts.get(eKey) ?? 0) + 1);
    }
    bucket.durationMsSum += event.durationMs;
    if (event.durationMs > bucket.durationMsMax) {
      bucket.durationMsMax = event.durationMs;
    }
    this.redByBinding.set(bucketKey, bucket);

    if (stateTransitionKey) {
      this.transitionCounts.set(
        stateTransitionKey,
        (this.transitionCounts.get(stateTransitionKey) ?? 0) + 1
      );
    }
  }

  async evaluateReadiness(): Promise<{
    readonly ready: boolean;
    readonly checks: readonly ReadinessCheckResult[];
  }> {
    const checks: ReadinessCheckResult[] = [];
    for (const probe of this.readinessProbes) {
      try {
        checks.push(await probe());
      } catch (err) {
        checks.push({
          name: "probe",
          ready: false,
          detail: err instanceof Error ? err.message : "Probe threw exception"
        });
      }
    }
    return {
      ready: checks.every((c) => c.ready),
      checks
    };
  }

  getMetricsSnapshot(): {
    readonly bindings: Readonly<Record<string, RedMetricBucket>>;
    readonly errors: Readonly<Record<string, number>>;
    readonly transitions: Readonly<Record<string, number>>;
  } {
    return {
      bindings: Object.fromEntries(
        [...this.redByBinding.entries()].map(([k, v]) => [k, { ...v }])
      ),
      errors: Object.fromEntries(this.errorCounts.entries()),
      transitions: Object.fromEntries(this.transitionCounts.entries())
    };
  }

  exportPrometheusText(): string {
    const lines: string[] = [
      "# HELP usm_requests_total Total USM operations executed per module and binding.",
      "# TYPE usm_requests_total counter",
      "# HELP usm_errors_total Total failed USM operations per module and binding.",
      "# TYPE usm_errors_total counter",
      "# HELP usm_duration_ms_sum Cumulative execution duration in milliseconds.",
      "# TYPE usm_duration_ms_sum counter"
    ];

    for (const [key, b] of this.redByBinding.entries()) {
      const [mod, bind] = key.split("::");
      const labels = `module="${mod}",binding="${bind}"`;
      lines.push(`usm_requests_total{${labels}} ${b.requestsTotal}`);
      lines.push(`usm_errors_total{${labels}} ${b.errorsTotal}`);
      lines.push(`usm_duration_ms_sum{${labels}} ${b.durationMsSum.toFixed(3)}`);
    }

    if (this.transitionCounts.size > 0) {
      lines.push(
        "# HELP usm_state_transitions_total Total state transitions committed.",
        "# TYPE usm_state_transitions_total counter"
      );
      for (const [tKey, count] of this.transitionCounts.entries()) {
        const [mod, targetState] = tKey.split("::");
        lines.push(
          `usm_state_transitions_total{module="${mod}",to_state="${targetState}"} ${count}`
        );
      }
    }

    return lines.join("\n") + "\n";
  }
}

// Pure Hexagonal Decorator wrapping DispatchPort & QueryPort without touching Zero-I/O SkeletonMachine
export class InstrumentedMachineDecorator implements DispatchPort, QueryPort {
  constructor(
    private readonly moduleId: string,
    private readonly inner: DispatchPort & QueryPort,
    private readonly hub: UsmObservabilityHub
  ) {}

  async dispatch(envelope: DispatchEnvelope): Promise<ExecutionResult> {
    const trace = this.hub.currentTrace() ?? parseOrCreateTraceContext();
    const span = createChildSpanContext(trace);
    const t0 = performance.now();
    return this.hub.runWithTrace(span, async () => {
      const res = await this.inner.dispatch(envelope);
      const durationMs = performance.now() - t0;
      this.hub.recordSpan(
        {
          timestamp: new Date().toISOString(),
          level: res.ok ? "info" : res.code === "INVARIANT_VIOLATION" ? "warn" : "error",
          traceId: span.traceId,
          spanId: span.spanId,
          parentSpanId: span.parentSpanId,
          moduleId: this.moduleId,
          operationKind: "dispatch",
          bindingId: envelope.bindingId,
          targetId: res.ok ? res.id : envelope.targetId,
          outcome: res.ok ? res.status : res.code,
          durationMs
        },
        res.ok ? `${this.moduleId}::${res.state}` : undefined
      );
      return res;
    });
  }

  async read(envelope: { readonly bindingId: string; readonly targetId: string }): Promise<QueryResult> {
    const trace = this.hub.currentTrace() ?? parseOrCreateTraceContext();
    const span = createChildSpanContext(trace);
    const t0 = performance.now();
    return this.hub.runWithTrace(span, async () => {
      const res = await this.inner.read(envelope);
      this.hub.recordSpan({
        timestamp: new Date().toISOString(),
        level: res.ok ? "info" : "warn",
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        moduleId: this.moduleId,
        operationKind: "read",
        bindingId: envelope.bindingId,
        targetId: envelope.targetId,
        outcome: res.ok ? "OK" : res.code,
        durationMs: performance.now() - t0
      });
      return res;
    });
  }

  async search(envelope: {
    readonly bindingId: string;
    readonly criteria?: SearchCriteria;
  }): Promise<SearchResult> {
    const trace = this.hub.currentTrace() ?? parseOrCreateTraceContext();
    const span = createChildSpanContext(trace);
    const t0 = performance.now();
    return this.hub.runWithTrace(span, async () => {
      const res = await this.inner.search(envelope);
      this.hub.recordSpan({
        timestamp: new Date().toISOString(),
        level: res.ok ? "info" : "warn",
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        moduleId: this.moduleId,
        operationKind: "search",
        bindingId: envelope.bindingId,
        outcome: res.ok ? "OK" : res.code,
        durationMs: performance.now() - t0
      });
      return res;
    });
  }

  async history(envelope: {
    readonly bindingId: string;
    readonly targetId: string;
  }): Promise<HistoryResult> {
    const trace = this.hub.currentTrace() ?? parseOrCreateTraceContext();
    const span = createChildSpanContext(trace);
    const t0 = performance.now();
    return this.hub.runWithTrace(span, async () => {
      const res = await this.inner.history(envelope);
      this.hub.recordSpan({
        timestamp: new Date().toISOString(),
        level: res.ok ? "info" : "warn",
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        moduleId: this.moduleId,
        operationKind: "history",
        bindingId: envelope.bindingId,
        targetId: envelope.targetId,
        outcome: res.ok ? "OK" : res.code,
        durationMs: performance.now() - t0
      });
      return res;
    });
  }
}
