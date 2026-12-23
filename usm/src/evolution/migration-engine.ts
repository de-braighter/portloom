import { computeFieldDiff, projectDelta } from "../kernel/delta-projector.js";
import { evalJsonLogic } from "../kernel/json-logic.js";
import type { ExtensionPort, StateStorePort, UnitOfWorkPort } from "../kernel/ports.js";
import type {
  ApplicationSkeleton,
  CompiledDeltaPlan,
  JsonLogicAst,
  JsonObj,
  StorageColumnPlan
} from "../kernel/skeleton-types.js";
import { compilePortDeltaPlan } from "../linker/schema-folder.js";

export type EvolutionChangeSeverity = "ADDITIVE" | "BREAKING";

export interface EvolutionIssue {
  readonly severity: EvolutionChangeSeverity;
  readonly code:
    | "COLUMN_ADDED"
    | "REQUIRED_FIELD_ADDED_WITHOUT_DEFAULT"
    | "COLUMN_REMOVED"
    | "COLUMN_TYPE_CHANGED"
    | "STATE_ADDED"
    | "STATE_REMOVED"
    | "TRANSITION_REMOVED"
    | "INBOUND_BINDING_REMOVED";
  readonly target: string;
  readonly detail: string;
}

export interface SchemaStateDiffReport {
  readonly fromModule: string;
  readonly toModule: string;
  readonly isBreaking: boolean;
  readonly requiresStateMigrationFor: readonly string[];
  readonly issues: readonly EvolutionIssue[];
  readonly postgresAlterDdl: readonly string[];
  readonly sqliteAlterDdl: readonly string[];
}

export function diffApplicationSkeletons(
  v1: ApplicationSkeleton,
  v2: ApplicationSkeleton
): SchemaStateDiffReport {
  const issues: EvolutionIssue[] = [];
  const requiresStateMigrationFor: string[] = [];
  const postgresAlterDdl: string[] = [];
  const sqliteAlterDdl: string[] = [];

  // 1. Compare Persistence Tables & Columns
  const p1 = v1.adapterPlans.persistence ?? {};
  const p2 = v2.adapterPlans.persistence ?? {};

  for (const [modelId, plan2] of Object.entries(p2)) {
    const plan1 = p1[modelId];
    if (!plan1) continue;

    const oldCols = new Map<string, StorageColumnPlan>(
      plan1.columns.map((c) => [c.columnName, c])
    );
    const newCols = new Map<string, StorageColumnPlan>(
      plan2.columns.map((c) => [c.columnName, c])
    );
    const model2 = v2.models[modelId];

    for (const [colName, col2] of newCols.entries()) {
      const col1 = oldCols.get(colName);
      const fieldDesc = model2?.fields[col2.domainField];
      if (!col1) {
        const hasDefault = fieldDesc?.defaultValue !== undefined;
        const isRequiredWithoutDefault = Boolean(fieldDesc?.required && !fieldDesc.readOnly && !hasDefault);
        issues.push({
          severity: isRequiredWithoutDefault ? "BREAKING" : "ADDITIVE",
          code: isRequiredWithoutDefault ? "REQUIRED_FIELD_ADDED_WITHOUT_DEFAULT" : "COLUMN_ADDED",
          target: `${plan2.table}.${colName}`,
          detail: isRequiredWithoutDefault
            ? `Added required field '${modelId}.${col2.domainField}' without default value`
            : `Added column '${plan2.table}.${colName}' (${col2.sqlKind})`
        });

        const pgType =
          col2.sqlKind === "JSON"
            ? "JSONB"
            : fieldDesc?.type === "boolean"
              ? "BOOLEAN"
              : col2.sqlKind === "INTEGER"
                ? "BIGINT"
                : col2.sqlKind === "REAL"
                  ? "DOUBLE PRECISION"
                  : "TEXT";
        const sqliteType =
          col2.sqlKind === "INTEGER" ? "INTEGER" : col2.sqlKind === "REAL" ? "REAL" : "TEXT";
        const defaultSql =
          fieldDesc?.defaultValue !== undefined
            ? ` DEFAULT ${formatSqlLiteral(fieldDesc.defaultValue)}`
            : "";

        postgresAlterDdl.push(
          `ALTER TABLE "public"."${plan2.table}" ADD COLUMN IF NOT EXISTS "${colName}" ${pgType}${defaultSql};`
        );
        sqliteAlterDdl.push(
          `ALTER TABLE "${plan2.table}" ADD COLUMN "${colName}" ${sqliteType}${defaultSql};`
        );
      } else if (col1.sqlKind !== col2.sqlKind) {
        issues.push({
          severity: "BREAKING",
          code: "COLUMN_TYPE_CHANGED",
          target: `${plan2.table}.${colName}`,
          detail: `Column SQL kind changed from '${col1.sqlKind}' to '${col2.sqlKind}'`
        });
      }
    }

    for (const colName of oldCols.keys()) {
      if (!newCols.has(colName)) {
        issues.push({
          severity: "BREAKING",
          code: "COLUMN_REMOVED",
          target: `${plan1.table}.${colName}`,
          detail: `Column '${plan1.table}.${colName}' was removed (requires Expand-Contract deprecation phase)`
        });
      }
    }
  }

  // 2. Compare State Machine Graphs (detect stranded live states!)
  for (const [machineId, m1] of Object.entries(v1.machines)) {
    const m2 = v2.machines[machineId];
    if (!m2) continue;

    for (const oldState of Object.keys(m1.states)) {
      if (!Object.hasOwn(m2.states, oldState)) {
        requiresStateMigrationFor.push(`${machineId}.${oldState}`);
        issues.push({
          severity: "BREAKING",
          code: "STATE_REMOVED",
          target: `${machineId}.${oldState}`,
          detail: `State '${oldState}' was removed in v2; live records in '${oldState}' require a stateRemap migration`
        });
      } else {
        const s1 = m1.states[oldState]!;
        const s2 = m2.states[oldState]!;
        for (const oldIntent of Object.keys(s1.transitions)) {
          if (!Object.hasOwn(s2.transitions, oldIntent)) {
            issues.push({
              severity: "BREAKING",
              code: "TRANSITION_REMOVED",
              target: `${machineId}.${oldState}.${oldIntent}`,
              detail: `Transition '${oldIntent}' from state '${oldState}' was removed`
            });
          }
        }
      }
    }

    for (const newState of Object.keys(m2.states)) {
      if (!Object.hasOwn(m1.states, newState)) {
        issues.push({
          severity: "ADDITIVE",
          code: "STATE_ADDED",
          target: `${machineId}.${newState}`,
          detail: `Added state '${newState}'`
        });
      }
    }
  }

  // 3. Compare Inbound Bindings (Contract Compatibility)
  for (const oldBindId of Object.keys(v1.bindings)) {
    if (oldBindId.startsWith("timer::") || oldBindId.startsWith("event::")) continue;
    if (!Object.hasOwn(v2.bindings, oldBindId)) {
      issues.push({
        severity: "BREAKING",
        code: "INBOUND_BINDING_REMOVED",
        target: oldBindId,
        detail: `Public inbound binding '${oldBindId}' was removed`
      });
    }
  }

  return {
    fromModule: v1.moduleId,
    toModule: v2.moduleId,
    isBreaking: issues.some((i) => i.severity === "BREAKING"),
    requiresStateMigrationFor,
    issues,
    postgresAlterDdl,
    sqliteAlterDdl
  };
}

function formatSqlLiteral(val: unknown): string {
  if (typeof val === "number") return String(val);
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  return `'${String(val).replace(/'/g, "''")}'`;
}

// --- Declarative Day-2 Data & State Upcaster ---

export interface DeclarativeMigrationPlan {
  readonly modelId: string;
  readonly rawFieldDelta?: JsonObj;
  readonly computedUpcasts?: Readonly<Record<string, JsonLogicAst>>;
  /**
   * Maps a removed/old state name either to a static target state string
   * OR to a JSONLogic expression returning the target v2 state string (e.g. state-splitting based on entity.totalAmount!).
   */
  readonly stateRemap?: Readonly<Record<string, string | JsonLogicAst>>;
}

export interface MigrationExecutionReport {
  readonly modelId: string;
  readonly scannedCount: number;
  readonly migratedCount: number;
  readonly unchangedCount: number;
}

export async function executeDeclarativeMigration(opts: {
  readonly v2Skeleton: ApplicationSkeleton;
  readonly plan: DeclarativeMigrationPlan;
  readonly store: StateStorePort;
  readonly uow: UnitOfWorkPort;
  readonly timestamp?: string;
  readonly extensions?: ExtensionPort;
}): Promise<MigrationExecutionReport> {
  const { v2Skeleton, plan, store, uow, extensions } = opts;
  const model2 = v2Skeleton.models[plan.modelId];
  const machine2 = v2Skeleton.machines[plan.modelId];
  if (!model2 || !machine2) {
    throw new Error(`Model/Machine '${plan.modelId}' does not exist in target v2 skeleton`);
  }

  const deltaPlan: CompiledDeltaPlan = compilePortDeltaPlan(
    Object.keys(model2.fields),
    plan.rawFieldDelta,
    new Set<string>()
  );

  const nowIso = opts.timestamp ?? new Date().toISOString();

  // Scan all records across pages
  let pageNumber = 0;
  const pageSize = 100;
  let scannedCount = 0;
  let migratedCount = 0;
  let unchangedCount = 0;

  while (true) {
    const page = await store.search(plan.modelId, { pageNumber, pageSize });
    if (page.data.length === 0) break;

    for (const record of page.data) {
      scannedCount += 1;
      const oldData = record.data;
      const oldState = String(oldData[machine2.stateField] ?? "");

      // 1. Project fields through 1:1 + Delta against v2 model whitelist
      const nextData: JsonObj = {
        ...projectDelta(oldData, deltaPlan, extensions),
        id: record.id
      };

      // Apply v2 schema defaults for newly introduced fields
      for (const [fName, fDesc] of Object.entries(model2.fields)) {
        if (nextData[fName] === undefined && fDesc.defaultValue !== undefined) {
          nextData[fName] = structuredClone(fDesc.defaultValue);
        }
      }

      // 2. Evaluate computed field upcasts
      for (const [targetField, ast] of Object.entries(plan.computedUpcasts ?? {})) {
        if (!Object.hasOwn(model2.fields, targetField)) {
          throw new Error(`Migration computedUpcast targets unknown v2 field '${plan.modelId}.${targetField}'`);
        }
        nextData[targetField] = evalJsonLogic(ast, { entity: nextData, old: oldData }, extensions);
      }

      // 3. Remap state if oldState has a remap rule
      let nextState = oldState;
      const remapRule = plan.stateRemap?.[oldState];
      if (remapRule !== undefined) {
        const evaluated =
          typeof remapRule === "string"
            ? remapRule
            : String(evalJsonLogic(remapRule, { entity: nextData, old: oldData }, extensions));
        nextState = evaluated;
      }

      if (!Object.hasOwn(machine2.states, nextState)) {
        throw new Error(
          `Migration failed for ${plan.modelId}/${record.id}: resulting state '${nextState}' is not valid in v2 state machine`
        );
      }
      nextData[machine2.stateField] = nextState;

      const diff = computeFieldDiff(oldData, nextData);
      if (Object.keys(diff).length === 0) {
        unchangedCount += 1;
        continue;
      }

      await uow.executeAtomically(async () => {
        await store.save(plan.modelId, record.id, record.version, nextData, diff, {
          intent: "MIGRATE_V2",
          state: nextState,
          principalSubject: "system:migration",
          timestamp: nowIso
        });
      });
      migratedCount += 1;
    }

    if (scannedCount >= page.totalCount) break;
    pageNumber += 1;
  }

  return {
    modelId: plan.modelId,
    scannedCount,
    migratedCount,
    unchangedCount
  };
}
