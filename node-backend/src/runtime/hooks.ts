import type { JsonRecord } from "../core/types.js";
import type { SpecDocument } from "../spec/model.js";
import { checkOutcomeExhaustiveness } from "../validator/validator.js";
import { expandSliceFlows } from "./desugar.js";

export type GuardFn = (aggregate: JsonRecord) => void;

export type DeciderFn = (
  aggregate: JsonRecord,
  loadedSlots: Record<string, JsonRecord>,
) => string;

export type MutatorFn = (
  aggregate: JsonRecord,
  input?: JsonRecord | null,
  loadedSlots?: Record<string, JsonRecord>,
) => JsonRecord | Promise<JsonRecord>;

export type OutOverrideFn = (
  aggregate: JsonRecord,
  input: JsonRecord | null,
  loadedSlots: Record<string, JsonRecord>,
) => unknown | Promise<unknown>;

export interface ConverterFn {
  toRight(fields: JsonRecord): JsonRecord;
  toLeft(value: JsonRecord): JsonRecord;
}

/**
 * Stores typed delta hook adapters registered by generated wiring code (zero reflection).
 */
export class HookRegistry {
  private readonly guards = new Map<string, GuardFn>();
  private readonly deciders = new Map<string, DeciderFn>();
  private readonly deciderOutcomes = new Map<string, string[]>();
  private readonly mutators = new Map<string, MutatorFn>();
  private readonly converters = new Map<string, ConverterFn>();
  private readonly outOverrides = new Map<string, OutOverrideFn>();

  public registerGuard(id: string, fn: GuardFn): void {
    this.guards.set(id, fn);
  }

  public registerDecider(id: string, outcomes: string[], fn: DeciderFn): void {
    this.deciders.set(id, fn);
    this.deciderOutcomes.set(id, [...outcomes]);
  }

  public registerMutator(id: string, fn: MutatorFn): void {
    this.mutators.set(id, fn);
  }

  public registerConverter(id: string, converter: ConverterFn): void {
    this.converters.set(id, converter);
  }

  public registerOutOverride(id: string, fn: OutOverrideFn): void {
    this.outOverrides.set(id, fn);
  }

  public getGuard(id: string): GuardFn | undefined {
    return this.guards.get(id);
  }

  public getDecider(id: string): DeciderFn | undefined {
    return this.deciders.get(id);
  }

  public getMutator(id: string): MutatorFn | undefined {
    return this.mutators.get(id);
  }

  public getConverter(id: string): ConverterFn | undefined {
    return this.converters.get(id);
  }

  public getOutOverride(id: string): OutOverrideFn | undefined {
    return this.outOverrides.get(id);
  }

  public validateAgainst(doc: SpecDocument): void {
    const missing: string[] = [];
    for (const slName of doc.extension.sliceOrder) {
      const sl = doc.extension.slices.get(slName);
      if (!sl) continue;
      for (const fm of sl.model.map.values()) {
        if (fm.converterHook && !this.converters.has(fm.converterHook)) {
          missing.push(`converter:${fm.converterHook}`);
        }
      }
      for (const flow of expandSliceFlows(sl, doc.extension.templates).values()) {
        for (const guardId of flow.when.guards) {
          if (!this.guards.has(guardId)) {
            missing.push(`guard:${guardId}`);
          }
        }
        if (flow.decide) {
          if (!this.deciders.has(flow.decide)) {
            missing.push(`decider:${flow.decide}`);
          } else {
            const declared = this.deciderOutcomes.get(flow.decide);
            if (declared) {
              checkOutcomeExhaustiveness(sl.name, flow.name, declared, flow.on);
            }
          }
        }
        if (flow.outcome?.mutator && !this.mutators.has(flow.outcome.mutator)) {
          missing.push(`mutator:${flow.outcome.mutator}`);
        }
        for (const branch of flow.on.values()) {
          if (branch.mutator && !this.mutators.has(branch.mutator)) {
            missing.push(`mutator:${branch.mutator}`);
          }
        }
        if (flow.outOverrideHook && !this.outOverrides.has(flow.outOverrideHook)) {
          missing.push(`outOverride:${flow.outOverrideHook}`);
        }
      }
    }
    if (missing.length > 0) {
      missing.sort();
      throw new Error(`missing registered Portloom hook(s): [${missing.join(", ")}]`);
    }
  }
}
