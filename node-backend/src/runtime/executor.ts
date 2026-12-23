import { randomUUID } from "node:crypto";
import type {
  EventEnvelope,
  ExecutionContext,
  JsonRecord,
  ScheduledTimer,
  SearchRequest,
  SearchResponse,
  Versioned,
} from "../core/types.js";
import {
  createInvalidStateError,
  createNotFoundError,
  createOptimisticLockError,
  createTenantClaimRequiredError,
} from "../errors/problem.js";
import {
  effectiveOutcome,
  flowContainsState,
  formatFlowRef,
  hasStateIn,
  isCreationFlow,
  isDecisionFlow,
  isTerminalState,
  type CommitMode,
  type EmitStep,
  type FlowDefinition,
  type FlowRef,
  type LoadStep,
  type Slice,
  type SpecDocument,
} from "../spec/model.js";
import { expandSliceFlows } from "./desugar.js";
import { HookRegistry } from "./hooks.js";
import {
  cloneRecord,
  deepClone,
  isRecord,
  mapProjectionBySchema,
  mapWireToDomain,
  readPath,
  serverOwnedFields,
} from "./mapper.js";
import {
  RealClock,
  UnsupportedHttpBindingInvoker,
  type Clock,
  type HttpBindingInvoker,
  type InboxStore,
  type OutboxStore,
  type PersistencePort,
  type TimerStore,
  type UnitOfWork,
} from "./ports.js";

export interface FlowResult {
  value: JsonRecord | null;
  searchPage: SearchResponse | null;
  version: number;
  allowedFlows: string[];
  blockedFlows: Record<string, string>;
  events: EventEnvelope[];
  outOverrideValue?: unknown;
}

interface OutcomeResolution {
  aggregate: JsonRecord;
  targetState: string;
  commit: CommitMode;
  emits: EmitStep[];
}

export interface EngineOptions {
  document: SpecDocument;
  hooks?: HookRegistry;
  clock?: Clock;
  unitOfWork?: UnitOfWork | null;
  outbox?: OutboxStore | null;
  inbox?: InboxStore | null;
  timers?: TimerStore | null;
  httpInvoker?: HttpBindingInvoker;
  persistence?: Map<string, PersistencePort>;
}

/**
 * Unified 5-step flow kernel:
 * when -> concurrent loads -> decide/mutate -> atomic tx commit + timer cancel/arm + outbox -> response.
 */
export class Engine {
  public readonly document: SpecDocument;
  public readonly hooks: HookRegistry;
  public readonly clock: Clock;
  public readonly unitOfWork: UnitOfWork | null;
  public readonly outbox: OutboxStore | null;
  public readonly inbox: InboxStore | null;
  public readonly timers: TimerStore | null;
  public readonly httpInvoker: HttpBindingInvoker;
  public readonly persistence: Map<string, PersistencePort>;
  public readonly expandedFlows = new Map<string, Map<string, FlowDefinition>>();
  public readonly opIdsByFlowKey = new Map<string, string>();

  public constructor(opts: EngineOptions) {
    this.document = opts.document;
    this.hooks = opts.hooks ?? new HookRegistry();
    this.clock = opts.clock ?? new RealClock();
    this.unitOfWork = opts.unitOfWork ?? null;
    this.outbox = opts.outbox ?? null;
    this.inbox = opts.inbox ?? null;
    this.timers = opts.timers ?? null;
    this.httpInvoker = opts.httpInvoker ?? new UnsupportedHttpBindingInvoker();
    this.persistence = opts.persistence ?? new Map();

    for (const [name, sl] of this.document.extension.slices) {
      this.expandedFlows.set(name, expandSliceFlows(sl, this.document.extension.templates));
    }
    for (const op of this.document.pathOperations) {
      if (op.operationId) {
        this.opIdsByFlowKey.set(formatFlowRef(op.binding.flow), op.operationId);
      }
    }
  }

  public allowedHttpOperationIds(sliceName: string, flowNames: string[]): string[] {
    const out: string[] = [];
    for (const fn of flowNames) {
      const opId = this.opIdsByFlowKey.get(`${sliceName}.${fn}`);
      if (opId) out.push(opId);
    }
    return out;
  }

  public blockedHttpOperationIds(
    sliceName: string,
    blocked: Record<string, string>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [fn, reason] of Object.entries(blocked)) {
      const opId = this.opIdsByFlowKey.get(`${sliceName}.${fn}`);
      if (opId) out[opId] = reason;
    }
    return out;
  }

  public async executeFlow(params: {
    ref: FlowRef;
    key?: string;
    input?: JsonRecord | null;
    searchReq?: SearchRequest | null;
    execCtx?: ExecutionContext;
  }): Promise<FlowResult> {
    const { ref, key = "", input = null, searchReq = null, execCtx = {} } = params;
    const sl = this.document.extension.slices.get(ref.slice);
    if (!sl) {
      throw createNotFoundError("slice", ref.slice);
    }
    const flow = this.expandedFlows.get(ref.slice)?.get(ref.flow);
    if (!flow) {
      throw createNotFoundError("flow", formatFlowRef(ref));
    }

    if (sl.http) {
      return this.executeHttpBindingFlow(sl, flow, key, input, searchReq, execCtx, true);
    }

    if (!execCtx.isSystem && execCtx.securityEnabled && sl.model.addFields.has("tenantId")) {
      this.requireVerifiedTenant(sl, execCtx);
    }

    if (isPureSearchFlow(flow)) {
      const port = this.requirePersistence(sl.name);
      const baseReq: SearchRequest = searchReq ?? { filters: [], page: 0, size: 20, sort: [] };
      const scopedReq = this.applyTenantFilter(sl, baseReq, execCtx);
      const page = await port.search(scopedReq);
      return { value: null, searchPage: page, version: 0, allowedFlows: [], blockedFlows: {}, events: [] };
    }

    if (isPureReadFlow(flow)) {
      const port = this.requirePersistence(sl.name);
      const loaded = await port.readVersioned(key);
      if (!loaded) {
        throw createNotFoundError(sl.name, key);
      }
      this.enforceTenantAccess(sl, key, loaded.value, execCtx);
      this.runGuards(flow.when.guards, loaded.value);
      const availability = this.evaluateFlowAvailability(sl, loaded.value);
      return {
        value: loaded.value,
        searchPage: null,
        version: loaded.version,
        allowedFlows: availability.allowed,
        blockedFlows: availability.blocked,
        events: [],
      };
    }

    if (isCreationFlow(flow, sl.state) || (key === "" && effectiveOutcome(flow).commit === "insert")) {
      return this.executeCreationFlow(sl, flow, input, execCtx);
    }

    return this.executeExistingOrStatelessFlow(sl, flow, key, input, execCtx);
  }

  public async runTx<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.unitOfWork) {
      return fn();
    }
    return this.unitOfWork.runInTx(fn);
  }

  private async executeHttpBindingFlow(
    sl: Slice,
    flow: FlowDefinition,
    key: string,
    input: JsonRecord | null,
    searchReq: SearchRequest | null,
    execCtx: ExecutionContext,
    required: boolean,
  ): Promise<FlowResult> {
    const httpBinding = sl.http;
    const op = httpBinding?.ops.get(flow.name);
    if (!httpBinding || !op) {
      throw new Error(`HTTP binding slice '${sl.name}' does not define op '${flow.name}'`);
    }

    let requestPayload: unknown = input;
    if (searchReq) {
      requestPayload = searchReq;
    } else if (op.request.fromSchema && input) {
      requestPayload = mapProjectionBySchema(this.document, op.request.fromSchema, input);
    }

    let idempotencyKey = "";
    if (op.idempotencyKeyFrom) {
      const fromInput = readPath(input, op.idempotencyKeyFrom);
      if (fromInput !== undefined && fromInput !== null) {
        idempotencyKey = String(fromInput);
      } else if (key) {
        idempotencyKey = key;
      }
    }

    const res = await this.httpInvoker.invoke({
      sliceName: sl.name,
      flowName: flow.name,
      binding: httpBinding,
      op,
      key,
      requestPayload,
      idempotencyKey,
      execCtx,
    });
    if (!res.found) {
      if (required) {
        throw createNotFoundError(sl.name, key || flow.name);
      }
      return { value: null, searchPage: null, version: 0, allowedFlows: [], blockedFlows: {}, events: [] };
    }
    if (isSearchResponse(res.value)) {
      return { value: null, searchPage: res.value, version: 0, allowedFlows: [], blockedFlows: {}, events: [] };
    }
    const valMap = isRecord(res.value) ? res.value : null;
    if (valMap) {
      this.runGuards(flow.when.guards, valMap);
    }
    return { value: valMap, searchPage: null, version: 0, allowedFlows: [], blockedFlows: {}, events: [] };
  }

  private async executeCreationFlow(
    sl: Slice,
    flow: FlowDefinition,
    input: JsonRecord | null,
    execCtx: ExecutionContext,
  ): Promise<FlowResult> {
    const defaults: JsonRecord = { [sl.key]: randomUUID() };
    if (sl.state) {
      defaults[sl.state.field] = effectiveOutcome(flow).toState || sl.state.initial;
    }
    if (sl.model.addFields.has("tenantId")) {
      if (execCtx.securityEnabled && !execCtx.isSystem) {
        defaults.tenantId = this.requireVerifiedTenant(sl, execCtx);
      } else {
        const tid = typeof execCtx.actor?.tenantId === "string" ? execCtx.actor.tenantId.trim() : "";
        defaults.tenantId = tid || "00000000-0000-0000-0000-000000000000";
      }
    }

    const aggregate = mapWireToDomain(this.document, sl, this.hooks, input, defaults);
    const loadedSlots = await this.executeLoadsConcurrently(sl, aggregate, flow, execCtx);
    this.runGuards(flow.when.guards, aggregate);
    const resolved = await this.resolveOutcome(flow, aggregate, input, loadedSlots);
    for (const [k, v] of Object.entries(defaults)) {
      resolved.aggregate[k] = deepClone(v);
    }
    if (sl.state && resolved.targetState) {
      resolved.aggregate[sl.state.field] = resolved.targetState;
    }

    return this.runTx(async () => {
      let saved: Versioned = { value: resolved.aggregate, version: 0 };
      if (resolved.commit !== "none") {
        saved = await this.applyCommit(sl, resolved.commit, resolved.aggregate, 0);
      }
      const aggId = String(saved.value[sl.key]);
      if (sl.state && resolved.targetState && this.timers) {
        await this.armTimersForState(sl, aggId, resolved.targetState);
      }
      const events = await this.stageEmits(saved.value, resolved.emits, execCtx);
      const availability = this.evaluateFlowAvailability(sl, saved.value);
      const outOverrideValue = await this.evaluateOutOverride(flow, saved.value, input, loadedSlots);
      return {
        value: saved.value,
        searchPage: null,
        version: saved.version,
        allowedFlows: availability.allowed,
        blockedFlows: availability.blocked,
        events,
        ...(outOverrideValue !== undefined ? { outOverrideValue } : {}),
      };
    });
  }

  private async executeExistingOrStatelessFlow(
    sl: Slice,
    flow: FlowDefinition,
    key: string,
    input: JsonRecord | null,
    execCtx: ExecutionContext,
  ): Promise<FlowResult> {
    let loaded: Versioned | null = null;
    let current: JsonRecord;
    let currentState = "";

    if (key) {
      const port = this.requirePersistence(sl.name);
      loaded = await port.readVersioned(key);
      if (!loaded) {
        throw createNotFoundError(sl.name, key);
      }
      this.enforceTenantAccess(sl, key, loaded.value, execCtx);
      if (execCtx.ifMatch !== null && execCtx.ifMatch !== undefined && execCtx.ifMatch !== loaded.version) {
        throw createOptimisticLockError(sl.name, key, execCtx.ifMatch, loaded.version);
      }
      if (isPureCrudUpdateFlow(flow) && !execCtx.isSystem && input !== null) {
        const preserved: JsonRecord = {};
        for (const ownedKey of serverOwnedFields(sl)) {
          if (ownedKey in loaded.value) {
            preserved[ownedKey] = deepClone(loaded.value[ownedKey]);
          }
        }
        current = mapWireToDomain(this.document, sl, this.hooks, input, preserved);
      } else {
        current = cloneRecord(loaded.value);
      }
      if (sl.state) {
        currentState = String(current[sl.state.field] ?? "");
        if (hasStateIn(flow) && !flowContainsState(flow, currentState)) {
          throw createInvalidStateError(sl.name, flow.name, currentState, flow.when.stateIn);
        }
      }
    } else {
      current = mapWireToDomain(this.document, sl, this.hooks, input, null);
      if (sl.state) {
        currentState = current[sl.state.field] !== undefined ? String(current[sl.state.field]) : "";
        if (hasStateIn(flow) && !flowContainsState(flow, currentState)) {
          throw createInvalidStateError(sl.name, flow.name, currentState, flow.when.stateIn);
        }
      }
    }

    // Parallel outbound HTTP loads execute OUTSIDE the database transaction.
    const loadedSlots = await this.executeLoadsConcurrently(sl, current, flow, execCtx);
    this.runGuards(flow.when.guards, current);
    const resolved = await this.resolveOutcome(flow, current, input, loadedSlots);
    if (loaded) {
      for (const ownedKey of serverOwnedFields(sl)) {
        if (ownedKey in loaded.value) {
          resolved.aggregate[ownedKey] = deepClone(loaded.value[ownedKey]);
        }
      }
    }
    if (sl.state && resolved.targetState) {
      resolved.aggregate[sl.state.field] = resolved.targetState;
    }

    const expectedVersion = loaded ? loaded.version : 0;
    return this.runTx(async () => {
      let saved: Versioned;
      if (resolved.commit === "none") {
        saved = loaded ?? { value: resolved.aggregate, version: expectedVersion };
      } else {
        saved = await this.applyCommit(sl, resolved.commit, resolved.aggregate, expectedVersion);
      }
      if (sl.state && key && resolved.targetState && resolved.targetState !== currentState && this.timers) {
        await this.timers.cancelTimersLeavingState(sl.name, key, resolved.targetState);
        await this.armTimersForState(sl, key, resolved.targetState);
      }
      const events = await this.stageEmits(saved.value, resolved.emits, execCtx);
      const availability = this.evaluateFlowAvailability(sl, saved.value);
      const outOverrideValue = await this.evaluateOutOverride(flow, saved.value, input, loadedSlots);
      return {
        value: saved.value,
        searchPage: null,
        version: saved.version,
        allowedFlows: availability.allowed,
        blockedFlows: availability.blocked,
        events,
        ...(outOverrideValue !== undefined ? { outOverrideValue } : {}),
      };
    });
  }

  private async evaluateOutOverride(
    flow: FlowDefinition,
    aggregate: JsonRecord,
    input: JsonRecord | null,
    loadedSlots: Record<string, JsonRecord>,
  ): Promise<unknown> {
    if (!flow.outOverrideHook) {
      return undefined;
    }
    const hook = this.hooks.getOutOverride(flow.outOverrideHook);
    if (!hook) {
      throw new Error(`outOverride hook '${flow.outOverrideHook}' is not registered`);
    }
    return hook(cloneRecord(aggregate), input ? cloneRecord(input) : null, loadedSlots);
  }

  private async resolveOutcome(
    flow: FlowDefinition,
    current: JsonRecord,
    input: JsonRecord | null,
    loadedSlots: Record<string, JsonRecord>,
  ): Promise<OutcomeResolution> {
    let next = cloneRecord(current);
    if (isDecisionFlow(flow)) {
      const decider = this.hooks.getDecider(flow.decide);
      if (!decider) {
        throw new Error(`decider hook '${flow.decide}' is not registered`);
      }
      const outcomeKey = decider(next, loadedSlots);
      const branch = flow.on.get(outcomeKey);
      if (!branch) {
        throw new Error(`decider '${flow.decide}' returned undeclared outcome '${outcomeKey}'`);
      }
      if (branch.mutator) {
        const mutator = this.hooks.getMutator(branch.mutator);
        if (!mutator) {
          throw new Error(`mutator hook '${branch.mutator}' is not registered`);
        }
        next = await mutator(next, input, loadedSlots);
      }
      return {
        aggregate: next,
        targetState: branch.toState,
        commit: branch.commit,
        emits: branch.emit,
      };
    }

    const oc = effectiveOutcome(flow);
    if (oc.mutator) {
      const mutator = this.hooks.getMutator(oc.mutator);
      if (!mutator) {
        throw new Error(`mutator hook '${oc.mutator}' is not registered`);
      }
      next = await mutator(next, input, loadedSlots);
    }
    return {
      aggregate: next,
      targetState: oc.toState,
      commit: oc.commit,
      emits: oc.emit,
    };
  }

  private async executeLoadsConcurrently(
    sourceSlice: Slice,
    aggregate: JsonRecord,
    flow: FlowDefinition,
    execCtx: ExecutionContext,
  ): Promise<Record<string, JsonRecord>> {
    if (flow.loadOrder.length === 0) {
      return {};
    }
    const entries = await Promise.all(
      flow.loadOrder.map(async (slot) => {
        const step = flow.load.get(slot);
        if (!step) return null;
        const val = await this.executeSingleLoad(sourceSlice, aggregate, step, execCtx);
        return [slot, val] as const;
      }),
    );
    const out: Record<string, JsonRecord> = {};
    for (const entry of entries) {
      if (entry && entry[1]) {
        out[entry[0]] = entry[1];
      }
    }
    return out;
  }

  private async executeSingleLoad(
    sourceSlice: Slice,
    aggregate: JsonRecord,
    step: LoadStep,
    execCtx: ExecutionContext,
  ): Promise<JsonRecord | null> {
    const targetSlice = this.document.extension.slices.get(step.call.slice);
    if (!targetSlice) {
      throw createNotFoundError("slice", step.call.slice);
    }
    const targetFlow = this.expandedFlows.get(targetSlice.name)?.get(step.call.flow);
    if (!targetFlow) {
      throw createNotFoundError("flow", formatFlowRef(step.call));
    }

    let keyForCall = "";
    let inputObj: JsonRecord | null = aggregate;
    if (step.inputFrom && step.inputFrom !== sourceSlice.name) {
      const rel = step.inputFrom.startsWith(`${sourceSlice.name}.`)
        ? step.inputFrom.slice(sourceSlice.name.length + 1)
        : step.inputFrom;
      const rawVal = readPath(aggregate, rel);
      if (isRecord(rawVal)) {
        inputObj = rawVal;
      } else if (rawVal !== undefined && rawVal !== null) {
        keyForCall = String(rawVal);
        inputObj = null;
      }
    }

    if (targetSlice.http) {
      const res = await this.executeHttpBindingFlow(
        targetSlice,
        targetFlow,
        keyForCall,
        inputObj,
        null,
        execCtx,
        step.required,
      );
      return res.value;
    }

    const port = this.requirePersistence(targetSlice.name);
    if (!keyForCall && inputObj && inputObj[targetSlice.key] !== undefined) {
      keyForCall = String(inputObj[targetSlice.key]);
    }
    const loaded = await port.readVersioned(keyForCall);
    if (!loaded) {
      if (step.required) {
        throw createNotFoundError(targetSlice.name, keyForCall);
      }
      return null;
    }
    return loaded.value;
  }

  private async applyCommit(
    sl: Slice,
    mode: CommitMode,
    aggregate: JsonRecord,
    expectedVersion: number,
  ): Promise<Versioned> {
    const port = this.requirePersistence(sl.name);
    switch (mode) {
      case "insert":
        return port.insert(aggregate);
      case "update":
        return port.updateVersioned(aggregate, expectedVersion);
      case "upsert":
        return port.upsert(aggregate);
      case "delete":
        await port.delete(String(aggregate[sl.key]));
        return { value: aggregate, version: expectedVersion + 1 };
      default:
        return { value: aggregate, version: expectedVersion };
    }
  }

  private async armTimersForState(sl: Slice, aggregateId: string, state: string): Promise<void> {
    if (!this.timers) return;
    const now = this.clock.now();
    for (const tim of this.document.extension.triggers.timers) {
      if (tim.target.flow.slice !== sl.name || !tim.inStates.includes(state)) continue;
      if (!tim.hasAfter && tim.atField) {
        throw new Error(`timer '${tim.id}' atField not supported in this runtime build`);
      }
      const sched: ScheduledTimer = {
        timerId: randomUUID(),
        sliceName: sl.name,
        aggregateId,
        timerName: tim.id,
        flowName: tim.target.flow.flow,
        inStates: [...tim.inStates],
        dueAt: new Date(now.getTime() + tim.afterMs),
        repeatEveryMs: tim.repeat?.everyMs ?? 0,
        hasRepeat: tim.repeat !== null,
        maxOccurrences: tim.repeat?.maxOccurrences ?? null,
        occurrencesFired: 0,
        cancelled: false,
        completed: false,
      };
      await this.timers.arm(sched);
    }
  }

  private async stageEmits(
    aggregate: JsonRecord,
    emits: EmitStep[],
    execCtx: ExecutionContext,
  ): Promise<EventEnvelope[]> {
    if (emits.length === 0 || !this.outbox) return [];
    const now = this.clock.now();
    const out: EventEnvelope[] = [];
    for (const emit of emits) {
      const payload = emit.projection.fromSchema
        ? mapProjectionBySchema(this.document, emit.projection.fromSchema, aggregate)
        : cloneRecord(aggregate);
      const ordRaw = emit.orderingKeyFrom ? readPath(aggregate, emit.orderingKeyFrom) : undefined;
      const env: EventEnvelope = {
        eventId: randomUUID(),
        eventType: emit.eventType,
        channel: emit.channel,
        orderingKey: ordRaw !== undefined && ordRaw !== null ? String(ordRaw) : "",
        correlationId: execCtx.correlationId ?? "",
        traceparent: execCtx.traceparent ?? "",
        occurredAt: now,
        payload,
      };
      await this.outbox.append(env);
      out.push(env);
    }
    return out;
  }

  private runGuards(guardIds: string[], aggregate: JsonRecord): void {
    for (const guardId of guardIds) {
      const fn = this.hooks.getGuard(guardId);
      if (!fn) {
        throw new Error(`guard hook '${guardId}' is not registered`);
      }
      fn(aggregate);
    }
  }

  private evaluateFlowAvailability(
    sl: Slice,
    aggregate: JsonRecord,
  ): { allowed: string[]; blocked: Record<string, string> } {
    if (!sl.state) return { allowed: [], blocked: {} };
    const rawState = aggregate[sl.state.field];
    if (rawState === undefined || rawState === null) return { allowed: [], blocked: {} };
    const currentState = String(rawState);
    const isTerminal = isTerminalState(sl.state, currentState);

    const allowed: string[] = [];
    const blocked: Record<string, string> = {};
    const expanded = this.expandedFlows.get(sl.name);
    if (!expanded) return { allowed, blocked };

    const seen = new Set<string>(sl.flowOrder);
    const ordered = [...sl.flowOrder];
    for (const fn of expanded.keys()) {
      if (!seen.has(fn)) ordered.push(fn);
    }

    for (const fn of ordered) {
      const candidate = expanded.get(fn);
      if (!candidate || !hasStateIn(candidate)) continue;
      if (flowContainsState(candidate, currentState)) {
        const guardErr = this.evaluateGuardsNonFatal(candidate.when.guards, aggregate);
        if (!guardErr) {
          allowed.push(candidate.name);
        } else {
          blocked[candidate.name] = candidate.when.blockedReason || guardErr;
        }
      } else if (!isTerminal && candidate.when.blockedReason) {
        blocked[candidate.name] = candidate.when.blockedReason;
      }
    }

    return { allowed, blocked };
  }

  private evaluateGuardsNonFatal(guardIds: string[], aggregate: JsonRecord): string {
    for (const guardId of guardIds) {
      const fn = this.hooks.getGuard(guardId);
      if (!fn) continue;
      try {
        fn(aggregate);
      } catch (err) {
        return err instanceof Error && err.message ? err.message : `Blocked by guard '${guardId}'`;
      }
    }
    return "";
  }

  private requireVerifiedTenant(sl: Slice, execCtx: ExecutionContext): string {
    const tid = typeof execCtx.actor?.tenantId === "string" ? execCtx.actor.tenantId.trim() : "";
    if (!tid) {
      throw createTenantClaimRequiredError(sl.name);
    }
    return tid;
  }

  private applyTenantFilter(
    sl: Slice,
    req: SearchRequest,
    execCtx: ExecutionContext,
  ): SearchRequest {
    if (!sl.model.addFields.has("tenantId") || execCtx.isSystem) {
      return req;
    }
    if (execCtx.securityEnabled) {
      const tid = this.requireVerifiedTenant(sl, execCtx);
      return {
        ...req,
        filters: [...req.filters, { field: "tenantId", op: "eq", value: tid }],
      };
    }
    const tid = typeof execCtx.actor?.tenantId === "string" ? execCtx.actor.tenantId.trim() : "";
    if (!tid) {
      return req;
    }
    return {
      ...req,
      filters: [...req.filters, { field: "tenantId", op: "eq", value: tid }],
    };
  }

  private enforceTenantAccess(
    sl: Slice,
    id: string,
    entity: JsonRecord,
    execCtx: ExecutionContext,
  ): void {
    if (!sl.model.addFields.has("tenantId") || execCtx.isSystem) {
      return;
    }
    const entityTenant = typeof entity.tenantId === "string" ? entity.tenantId.trim() : "";
    if (execCtx.securityEnabled) {
      const actorTenant = this.requireVerifiedTenant(sl, execCtx);
      if (!entityTenant || actorTenant.toLowerCase() !== entityTenant.toLowerCase()) {
        throw createNotFoundError(sl.name, id);
      }
      return;
    }
    const actorTenant = typeof execCtx.actor?.tenantId === "string" ? execCtx.actor.tenantId.trim() : "";
    if (actorTenant && (!entityTenant || actorTenant.toLowerCase() !== entityTenant.toLowerCase())) {
      throw createNotFoundError(sl.name, id);
    }
  }

  private requirePersistence(sliceName: string): PersistencePort {
    const port = this.persistence.get(sliceName);
    if (!port) {
      throw new Error(`no persistence adapter wired for slice '${sliceName}'`);
    }
    return port;
  }
}

function isPureCrudUpdateFlow(flow: FlowDefinition): boolean {
  const oc = effectiveOutcome(flow);
  return (
    !isDecisionFlow(flow) &&
    !hasStateIn(flow) &&
    oc.mutator === "" &&
    oc.toState === "" &&
    (oc.commit === "update" || oc.commit === "upsert")
  );
}

function isPureSearchFlow(flow: FlowDefinition): boolean {
  const oc = effectiveOutcome(flow);
  return (
    flow.name === "search" &&
    !isDecisionFlow(flow) &&
    !hasStateIn(flow) &&
    oc.commit === "none" &&
    oc.mutator === "" &&
    oc.toState === ""
  );
}

function isPureReadFlow(flow: FlowDefinition): boolean {
  const oc = effectiveOutcome(flow);
  return (
    flow.name === "read" &&
    !isDecisionFlow(flow) &&
    !hasStateIn(flow) &&
    flow.load.size === 0 &&
    flow.outOverrideHook === "" &&
    oc.commit === "none" &&
    oc.mutator === "" &&
    oc.toState === ""
  );
}

function isSearchResponse(value: unknown): value is SearchResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    typeof value.page === "number" &&
    typeof value.size === "number" &&
    typeof value.totalElements === "number"
  );
}
