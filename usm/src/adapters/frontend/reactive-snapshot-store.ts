import type {
  SearchCriteria,
  SearchPage,
  StateStorePort,
  StoredRecord,
  UnitOfWorkPort,
  Violation
} from "../../kernel/ports.js";
import type { JsonObj } from "../../kernel/skeleton-types.js";

export interface UiToastNotification {
  readonly level: "info" | "success" | "warning" | "error";
  readonly key: string;
}

export interface FrontendStoreSnapshot {
  readonly version: number;
  readonly state: string;
  readonly bundle: JsonObj;
  readonly pendingPorts: readonly string[];
  readonly serverErrorsByField: Readonly<Record<string, readonly string[]>>;
  readonly lastProblemCode?: string;
  readonly notifications: readonly UiToastNotification[];
}

export class ReactiveSnapshotStore implements StateStorePort, UnitOfWorkPort {
  private record: StoredRecord | null = null;
  private readonly pending = new Set<string>();
  private serverErrors: Record<string, readonly string[]> = {};
  private lastProblemCode?: string;
  private readonly toasts: UiToastNotification[] = [];
  private readonly listeners = new Set<() => void>();
  private batchDepth = 0;
  private dirtyDuringBatch = false;
  private cachedSnapshot: FrontendStoreSnapshot = {
    version: 0,
    state: "",
    bundle: {},
    pendingPorts: [],
    serverErrorsByField: {},
    notifications: []
  };

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): FrontendStoreSnapshot {
    return this.cachedSnapshot;
  }

  async executeAtomically<T>(work: () => Promise<T>): Promise<T> {
    this.batchDepth += 1;
    try {
      return await work();
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0 && this.dirtyDuringBatch) {
        this.dirtyDuringBatch = false;
        this.notifyListeners();
      }
    }
  }

  async load(_model: string, _id: string): Promise<StoredRecord | null> {
    return this.record ? structuredClone(this.record) : null;
  }

  async search(_model: string, _criteria: SearchCriteria): Promise<SearchPage<StoredRecord>> {
    return {
      pageNumber: 0,
      pageSize: 20,
      totalCount: this.record ? 1 : 0,
      data: this.record ? [structuredClone(this.record)] : []
    };
  }

  async save(
    _model: string,
    id: string,
    _expectedVersion: number | null,
    nextData: JsonObj,
    _diff: JsonObj
  ): Promise<number> {
    const nextVersion = (this.record?.version ?? 0) + 1;
    this.record = {
      id,
      data: structuredClone(nextData),
      version: nextVersion
    };
    this.rebuildSnapshotAndEmit();
    return nextVersion;
  }

  setPortPending(portId: string, isPending: boolean): void {
    if (isPending) {
      this.pending.add(portId);
      this.lastProblemCode = undefined;
      this.serverErrors = {};
    } else {
      this.pending.delete(portId);
    }
    this.rebuildSnapshotAndEmit();
  }

  recordServerProblem(modelId: string, code: string, violations: readonly Violation[]): void {
    this.lastProblemCode = code;
    const mapped: Record<string, string[]> = {};
    for (const v of violations) {
      const key = v.field ? `${modelId}.${v.field}` : `${modelId}.__root__`;
      mapped[key] ??= [];
      mapped[key]!.push(v.errorKey);
    }
    this.serverErrors = mapped;
    this.rebuildSnapshotAndEmit();
  }

  pushNotification(toast: UiToastNotification): void {
    this.toasts.push(toast);
    this.rebuildSnapshotAndEmit();
  }

  private rebuildSnapshotAndEmit(): void {
    const bundle = this.record ? structuredClone(this.record.data) : {};
    this.cachedSnapshot = {
      version: this.record?.version ?? 0,
      state: typeof bundle["__state"] === "string" ? bundle["__state"] : "",
      bundle,
      pendingPorts: [...this.pending],
      serverErrorsByField: { ...this.serverErrors },
      lastProblemCode: this.lastProblemCode,
      notifications: [...this.toasts]
    };
    if (this.batchDepth > 0) {
      this.dirtyDuringBatch = true;
    } else {
      this.notifyListeners();
    }
  }

  private notifyListeners(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }
}
