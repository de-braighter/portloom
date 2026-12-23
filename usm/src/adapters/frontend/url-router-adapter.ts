import { getPathValue } from "../../kernel/json-logic.js";
import type { ExecutionResult } from "../../kernel/ports.js";
import type { SkeletonMachine } from "../../kernel/skeleton-machine.js";
import type { CompiledUrlRoutePlan, JsonObj } from "../../kernel/skeleton-types.js";
import type { ReactiveSnapshotStore } from "./reactive-snapshot-store.js";

interface CompiledUrlPattern {
  readonly plan: CompiledUrlRoutePlan;
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
}

export class UrlRouterSyncAdapter {
  private readonly patterns: readonly CompiledUrlPattern[];
  private currentPath = "/";
  private syncingFromUrl = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly machine: SkeletonMachine,
    private readonly store: ReactiveSnapshotStore
  ) {
    const routes = machine.skeleton.adapterPlans.urlRoutes ?? [];
    this.patterns = routes.map((plan) => compileUrlPattern(plan));

    this.unsubscribe = store.subscribe(() => {
      if (this.syncingFromUrl) return;
      const snap = store.getSnapshot();
      const derivedUrl = this.formatUrlForSnapshot(snap.state, snap.bundle);
      if (derivedUrl) {
        this.currentPath = derivedUrl;
      }
    });
  }

  getUrl(): string {
    return this.currentPath;
  }

  dispose(): void {
    this.unsubscribe();
  }

  async navigate(urlWithQuery: string): Promise<ExecutionResult> {
    const parsed = new URL(urlWithQuery, "http://localhost");
    for (const entry of this.patterns) {
      const match = entry.regex.exec(parsed.pathname);
      if (!match) continue;

      const bindings: JsonObj = {};
      for (let i = 0; i < entry.paramNames.length; i++) {
        const paramKey = entry.paramNames[i]!;
        const modelTarget = entry.plan.paramBindings[paramKey];
        if (modelTarget) {
          bindings[modelTarget] = decodeURIComponent(match[i + 1] ?? "");
        }
      }
      for (const [queryKey, modelTarget] of Object.entries(entry.plan.queryBindings)) {
        const qVal = parsed.searchParams.get(queryKey);
        if (qVal !== null) {
          bindings[modelTarget] = qVal;
        }
      }

      this.syncingFromUrl = true;
      try {
        this.currentPath = parsed.pathname + parsed.search;
        return await this.machine.dispatch({
          bindingId: "__NAVIGATE__",
          payload: {
            targetState: entry.plan.state,
            bindings
          }
        });
      } finally {
        this.syncingFromUrl = false;
      }
    }

    return {
      ok: false,
      code: "NOT_FOUND",
      message: `No frontend route matched '${urlWithQuery}'`
    };
  }

  private formatUrlForSnapshot(state: string, bundle: JsonObj): string | undefined {
    const matching =
      this.patterns.find((p) => p.plan.state === state) ??
      this.patterns.find((p) => state.startsWith(`${p.plan.state}.`));
    if (!matching) return undefined;

    let path = matching.plan.pathTemplate;
    for (const [paramKey, modelPath] of Object.entries(matching.plan.paramBindings)) {
      const val = getPathValue(bundle, modelPath);
      path = path.replace(`:${paramKey}`, encodeURIComponent(String(val ?? "")));
    }

    const qs = new URLSearchParams();
    for (const [queryKey, modelPath] of Object.entries(matching.plan.queryBindings)) {
      const val = getPathValue(bundle, modelPath);
      if (val !== undefined && val !== null && val !== "") {
        qs.set(queryKey, String(val));
      }
    }
    const queryStr = qs.toString();
    return queryStr ? `${path}?${queryStr}` : path;
  }
}

function compileUrlPattern(plan: CompiledUrlRoutePlan): CompiledUrlPattern {
  const paramNames: string[] = [];
  const regexSrc = plan.pathTemplate.replace(/:([a-zA-Z0-9_]+)/g, (_, name: string) => {
    paramNames.push(name);
    return "([^/]+)";
  });
  return {
    plan,
    regex: new RegExp(`^${regexSrc}$`),
    paramNames
  };
}
