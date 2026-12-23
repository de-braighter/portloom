import type { Interface as ReadlineInterface } from "node:readline";
import type { DispatchPort, EffectOutPort } from "../../kernel/ports.js";
import type { ApplicationSkeleton, CompiledFieldSemantics, JsonObj } from "../../kernel/skeleton-types.js";
import type { ReactiveSnapshotStore } from "./reactive-snapshot-store.js";
import type {
  ProjectedFieldNode,
  ProjectedSurfaceNode,
  ProjectedViewTree,
  SurfaceProjector
} from "./surface-projector.js";
import type { UrlRouterSyncAdapter } from "./url-router-adapter.js";
import { humanizeKey } from "./web-dom-design-system.js";

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: JsonObj;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObj;
}

export interface McpAgentSnapshot {
  readonly module: string;
  readonly locale: string;
  readonly url: string;
  readonly state: string;
  readonly activeDialogs: readonly string[];
  readonly enabledIntents: readonly { readonly intent: string; readonly role: string; readonly label: string }[];
  readonly disabledIntents: readonly string[];
  readonly forms: readonly {
    readonly model: string;
    readonly fields: readonly {
      readonly name: string;
      readonly label: string;
      readonly kind: string;
      readonly value: unknown;
      readonly editable: boolean;
      readonly required: boolean;
      readonly valid: boolean;
      readonly errors: readonly string[];
      readonly errorTexts?: readonly string[];
      readonly enumValues?: readonly (string | number)[];
      readonly lookupPort?: string;
    }[];
  }[];
  readonly collections: readonly {
    readonly rowIntent?: string;
    readonly columns: readonly string[];
    readonly totalCount: number;
    readonly rows: readonly JsonObj[];
  }[];
  readonly readViews: readonly {
    readonly model: string;
    readonly values: Readonly<Record<string, unknown>>;
  }[];
  readonly notifications: readonly { readonly level: string; readonly key: string }[];
  readonly lastProblemCode?: string;
}

export class UsmMcpAgentAdapter {
  private currentLocale: string;

  constructor(
    private readonly opts: {
      readonly skeleton: ApplicationSkeleton;
      readonly machine: DispatchPort;
      readonly store: ReactiveSnapshotStore;
      readonly router: UrlRouterSyncAdapter;
      readonly projector: SurfaceProjector;
      readonly effects: EffectOutPort;
      readonly i18nCatalogs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
      readonly defaultLocale?: string;
      readonly onLocaleChange?: (locale: string) => void;
    }
  ) {
    this.currentLocale =
      opts.defaultLocale ??
      (opts.i18nCatalogs ? Object.keys(opts.i18nCatalogs)[0] : undefined) ??
      "de";
  }

  getLocale(): string {
    return this.currentLocale;
  }

  setLocale(locale: string): void {
    this.currentLocale = locale;
    this.opts.onLocaleChange?.(locale);
  }

  getTools(): readonly McpToolDefinition[] {
    const routes = (this.opts.skeleton.adapterPlans.urlRoutes ?? []).map((r) => r.pathTemplate);
    return [
      {
        name: "usm_inspect_surface",
        description:
          "Returns the current semantic UI state, URL, visible forms & field validation errors, collections, read views, and HATEOAS/guard-enabled intents.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false
        }
      },
      {
        name: "usm_navigate",
        description: `Navigates to a declared frontend route (${routes.join(", ")}) and returns the updated semantic surface.`,
        inputSchema: {
          type: "object",
          required: ["url"],
          properties: {
            url: { type: "string", description: "Target route path (e.g. '/orders' or '/orders/new')" }
          },
          additionalProperties: false
        }
      },
      {
        name: "usm_patch_fields",
        description:
          "Updates one or more editable fields on a currently visible Form model and immediately re-evaluates all JSONLogic fieldPolicies and transition guards.",
        inputSchema: {
          type: "object",
          required: ["model", "fields"],
          properties: {
            model: { type: "string", description: "Target UIModel name of an active Form" },
            fields: { type: "object", description: "Key-value pairs of field values to update" }
          },
          additionalProperties: false
        }
      },
      {
        name: "usm_trigger_intent",
        description:
          "Triggers an enabled UI intent (button action, wizard step transition, filter change, or collection row selection) on the Frontend SkeletonMachine.",
        inputSchema: {
          type: "object",
          required: ["intent"],
          properties: {
            intent: { type: "string", description: "Intent identifier (e.g. 'START_CREATE', 'NEXT', 'SUBMIT_ORDER')" },
            payload: { type: "object", description: "Optional intent payload (e.g. { value: '<rowId>' } for row selection)" }
          },
          additionalProperties: false
        }
      },
      {
        name: "usm_list_lookup_options",
        description:
          "Loads available reference options (value + display label) for a lookup field via its declared OpenAPI searchPort.",
        inputSchema: {
          type: "object",
          required: ["model", "field"],
          properties: {
            model: { type: "string" },
            field: { type: "string" },
            query: { type: "string" }
          },
          additionalProperties: false
        }
      },
      {
        name: "usm_upload_document",
        description:
          "Stages a document via its Claim-Check uploadPort and attaches the resulting DocumentClaimRef to a 'document' or 'documentList' form field.",
        inputSchema: {
          type: "object",
          required: ["model", "field", "filename", "mimeType"],
          properties: {
            model: { type: "string" },
            field: { type: "string" },
            filename: { type: "string" },
            mimeType: { type: "string" },
            contentText: { type: "string" }
          },
          additionalProperties: false
        }
      },
      ...(this.opts.i18nCatalogs && Object.keys(this.opts.i18nCatalogs).length > 1
        ? [
            {
              name: "usm_set_locale",
              description:
                "Switches the active UI locale (e.g. 'de', 'fr', 'it') and returns the re-localized semantic surface.",
              inputSchema: {
                type: "object",
                required: ["locale"],
                properties: {
                  locale: { type: "string", enum: Object.keys(this.opts.i18nCatalogs) }
                },
                additionalProperties: false
              }
            }
          ]
        : [])
    ];
  }

  inspectAgentSnapshot(): McpAgentSnapshot {
    const view: ProjectedViewTree = this.opts.projector.project();
    const snap = this.opts.store.getSnapshot();

    const activeDict = this.opts.i18nCatalogs?.[this.currentLocale];
    const t = (key: string): string => humanizeKey(key, activeDict);

    const enabledIntents: { intent: string; role: string; label: string }[] = [];
    const disabledIntents: string[] = [];
    const seenIntents = new Set<string>();
    const forms: McpAgentSnapshot["forms"][number][] = [];
    const collections: McpAgentSnapshot["collections"][number][] = [];
    const readViewMap = new Map<string, Record<string, unknown>>();

    const recordTrigger = (tr: { readonly intent: string; readonly enabled: boolean; readonly role: string; readonly labelKey: string }): void => {
      if (seenIntents.has(tr.intent)) return;
      seenIntents.add(tr.intent);
      if (tr.enabled) {
        enabledIntents.push({
          intent: tr.intent,
          role: tr.role,
          label: t(tr.labelKey)
        });
      } else {
        disabledIntents.push(tr.intent);
      }
    };

    const mergeReadView = (node: ProjectedSurfaceNode): void => {
      if (!node.model) return;
      const target = readViewMap.get(node.model) ?? {};
      const fieldsList =
        node.groups && node.groups.length > 0
          ? node.groups.flatMap((g) => g.fields)
          : (node.fields ?? []).filter((f) => f.visible);
      for (const f of fieldsList) {
        target[f.name] = f.value;
      }
      readViewMap.set(node.model, target);
    };

    const collectFromNode = (node: ProjectedSurfaceNode): void => {
      for (const tr of node.triggers) {
        recordTrigger(tr);
      }

      if (node.archetype === "Form" && node.model) {
        forms.push({
          model: node.model,
          fields: (node.fields ?? [])
            .filter((f) => f.visible)
            .map((f: ProjectedFieldNode) => ({
              name: f.name,
              label: t(f.labelKey),
              kind: f.kind,
              value: f.value,
              editable: f.editable,
              required: f.required,
              valid: f.valid,
              errors: f.errors,
              errorTexts: f.errors.map((ek) => t(ek)),
              enumValues: f.enumValues,
              lookupPort: f.semantics?.searchPort
            }))
        });
      } else if (node.archetype === "Collection") {
        if (node.rowIntent && !seenIntents.has(node.rowIntent)) {
          seenIntents.add(node.rowIntent);
          enabledIntents.push({
            intent: node.rowIntent,
            role: "neutral",
            label: t(`${this.opts.skeleton.moduleId}.transitions.${node.rowIntent}`)
          });
        }
        collections.push({
          rowIntent: node.rowIntent,
          columns: node.columns ?? [],
          totalCount: node.totalCount ?? 0,
          rows: node.rows ?? []
        });
      } else if (node.archetype === "ReadView" && node.model) {
        mergeReadView(node);
        if (node.rowIntent && !seenIntents.has(node.rowIntent)) {
          seenIntents.add(node.rowIntent);
          enabledIntents.push({
            intent: node.rowIntent,
            role: "neutral",
            label: t(`${this.opts.skeleton.moduleId}.transitions.${node.rowIntent}`)
          });
        }
      }

      for (const child of Object.values(node.regions ?? {})) {
        collectFromNode(child);
      }
      if (node.content) collectFromNode(node.content);
      for (const item of node.items ?? []) {
        collectFromNode(item);
      }
      for (const tb of node.tabs ?? []) {
        for (const tr of tb.triggers) {
          recordTrigger(tr);
        }
        collectFromNode(tb.content);
      }
    };

    // If modal dialogs are active, focus agent intents/forms on active overlays,
    // while still collecting read-only background readViews/collections for context
    if (view.activeOverlays.length > 0) {
      for (const ov of view.activeOverlays) collectFromNode(ov);
      const collectReadOnlyContext = (node: ProjectedSurfaceNode): void => {
        if (node.archetype === "ReadView" && node.model) {
          mergeReadView(node);
        } else if (node.archetype === "Collection") {
          collections.push({
            rowIntent: node.rowIntent,
            columns: node.columns ?? [],
            totalCount: node.totalCount ?? 0,
            rows: node.rows ?? []
          });
        }
        for (const child of Object.values(node.regions ?? {})) collectReadOnlyContext(child);
        if (node.content) collectReadOnlyContext(node.content);
        for (const item of node.items ?? []) collectReadOnlyContext(item);
        for (const tb of node.tabs ?? []) collectReadOnlyContext(tb.content);
      };
      collectReadOnlyContext(view.root);
    } else {
      for (const nav of view.shell?.nav ?? []) {
        recordTrigger(nav.trigger);
      }
      collectFromNode(view.root);
    }

    const readViews: McpAgentSnapshot["readViews"][number][] = [...readViewMap.entries()].map(
      ([model, values]) => ({ model, values })
    );

    return {
      module: this.opts.skeleton.moduleId,
      locale: this.currentLocale,
      url: this.opts.router.getUrl(),
      state: view.state,
      activeDialogs: view.activeOverlays.map((o) => o.id ?? o.archetype),
      enabledIntents,
      disabledIntents,
      forms,
      collections,
      readViews,
      notifications: snap.notifications,
      lastProblemCode: snap.lastProblemCode
    };
  }

  async handleJsonRpc(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = request.id ?? null;

    // JSON-RPC notifications without id produce no response frame
    if (request.id === undefined && request.method.startsWith("notifications/")) {
      return null;
    }

    try {
      switch (request.method) {
        case "initialize":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              serverInfo: {
                name: `portloom-usm-${this.opts.skeleton.moduleId}`,
                version: "1.0.0"
              },
              capabilities: {
                tools: {},
                resources: {}
              }
            }
          };

        case "ping":
          return { jsonrpc: "2.0", id, result: {} };

        case "tools/list":
          return {
            jsonrpc: "2.0",
            id,
            result: { tools: this.getTools() }
          };

        case "resources/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              resources: [
                {
                  uri: `usm://${this.opts.skeleton.moduleId}/surface`,
                  name: "Current Semantic UI Surface",
                  mimeType: "application/json"
                }
              ]
            }
          };

        case "resources/read":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [
                {
                  uri: `usm://${this.opts.skeleton.moduleId}/surface`,
                  mimeType: "application/json",
                  text: JSON.stringify(this.inspectAgentSnapshot(), null, 2)
                }
              ]
            }
          };

        case "tools/call": {
          const toolName = String(request.params?.["name"] ?? "");
          const toolArgs = (request.params?.["arguments"] as JsonObj | undefined) ?? {};
          const outcome = await this.invokeTool(toolName, toolArgs);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: !outcome.ok,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(outcome.body)
                }
              ],
              structuredContent: outcome.body
            }
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${request.method}` }
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : "Internal MCP adapter error"
        }
      };
    }
  }

  attachStdio(rl: ReadlineInterface, writeLine: (line: string) => void): void {
    rl.on("line", (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      void (async () => {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const resp = await this.handleJsonRpc(req);
        if (resp !== null) {
          writeLine(JSON.stringify(resp));
        }
      })();
    });
  }

  private async invokeTool(
    name: string,
    args: JsonObj
  ): Promise<{ readonly ok: boolean; readonly body: JsonObj }> {
    switch (name) {
      case "usm_inspect_surface":
        return { ok: true, body: this.inspectAgentSnapshot() as unknown as JsonObj };

      case "usm_navigate": {
        const url = String(args["url"] ?? "/");
        const navRes = await this.opts.router.navigate(url);
        return {
          ok: navRes.ok,
          body: {
            navigationOk: navRes.ok,
            ...(navRes.ok ? {} : { errorCode: navRes.code, message: navRes.message }),
            surface: this.inspectAgentSnapshot()
          }
        };
      }

      case "usm_patch_fields": {
        const model = String(args["model"] ?? "");
        const fields = (args["fields"] as JsonObj | undefined) ?? {};
        const beforeSurface = this.inspectAgentSnapshot();
        const activeForm = beforeSurface.forms.find((f) => f.model === model);
        if (!activeForm) {
          return {
            ok: false,
            body: {
              errorCode: "FORM_NOT_ACTIVE",
              message: `Form model '${model}' is not editable in current state '${beforeSurface.state}'`,
              surface: beforeSurface
            }
          };
        }
        const patchRes = await this.opts.machine.dispatch({
          bindingId: "__PATCH_MODEL__",
          payload: { model, patch: fields }
        });
        return {
          ok: patchRes.ok,
          body: {
            patchedOk: patchRes.ok,
            surface: this.inspectAgentSnapshot()
          }
        };
      }

      case "usm_trigger_intent": {
        const intent = String(args["intent"] ?? "");
        const payload = args["payload"] as JsonObj | undefined;
        try {
          const res = await this.opts.machine.dispatch({
            bindingId: intent,
            payload
          });
          return {
            ok: res.ok,
            body: {
              intentOk: res.ok,
              ...(res.ok
                ? {}
                : {
                    errorCode: res.code,
                    message: res.message,
                    violations: res.violations
                  }),
              surface: this.inspectAgentSnapshot()
            }
          };
        } catch (err) {
          return {
            ok: false,
            body: {
              intentOk: false,
              errorCode: "UPSTREAM_PROBLEM",
              message: err instanceof Error ? err.message : "Upstream error",
              surface: this.inspectAgentSnapshot()
            }
          };
        }
      }

      case "usm_list_lookup_options": {
        const modelId = String(args["model"] ?? "");
        const fieldName = String(args["field"] ?? "");
        const query = typeof args["query"] === "string" ? args["query"] : undefined;
        const sem: CompiledFieldSemantics | undefined =
          this.opts.skeleton.models[modelId]?.fields[fieldName]?.semantics;
        if (!sem || (sem.kind !== "lookup" && sem.kind !== "autocomplete") || !sem.searchPort) {
          return {
            ok: false,
            body: {
              errorCode: "NOT_A_LOOKUP_FIELD",
              message: `Field '${modelId}.${fieldName}' has no lookup or autocomplete searchPort`
            }
          };
        }
        const snap = this.opts.store.getSnapshot();
        const modelData = (snap.bundle[modelId] as JsonObj | undefined) ?? {};
        const lookupPayload: JsonObj = {};
        if (sem.dependsOn) {
          for (const [qParam, localParentField] of Object.entries(sem.dependsOn)) {
            const parentVal = modelData[localParentField];
            if (parentVal === undefined || parentVal === null || parentVal === "") {
              return {
                ok: false,
                body: {
                  errorCode: "MISSING_PARENT_SELECTION",
                  message: `Field '${modelId}.${fieldName}' depends on '${localParentField}', which is not selected yet`
                }
              };
            }
            lookupPayload[qParam] = String(parentVal);
          }
        }
        if (query && query.trim() !== "") {
          lookupPayload[sem.searchParam ?? "q"] = query.trim();
        }
        if (sem.limit) {
          lookupPayload["pageSize"] = sem.limit;
        }
        const rawResp = (await this.opts.effects.emit(
          sem.searchPort,
          lookupPayload,
          {
            moduleId: this.opts.skeleton.moduleId,
            modelId,
            aggregateId: "lookup",
            version: 0,
            principalSubject: "mcp-agent",
            timestamp: new Date().toISOString()
          }
        )) as JsonObj | undefined;
        const rows = Array.isArray(rawResp?.["data"]) ? (rawResp["data"] as readonly JsonObj[]) : [];
        const valKey = sem.valueField ?? "id";
        const dispKey = sem.displayField ?? "name";
        return {
          ok: true,
          body: {
            options: rows.map((r) => ({
              value: String(r[valKey] ?? ""),
              label: String(r[dispKey] ?? r[valKey] ?? "")
            }))
          }
        };
      }

      case "usm_upload_document": {
        const modelId = String(args["model"] ?? "");
        const fieldName = String(args["field"] ?? "");
        const filename = String(args["filename"] ?? "document.bin");
        const mimeType = String(args["mimeType"] ?? "application/octet-stream");
        const contentText = String(args["contentText"] ?? "");
        const fieldDesc = this.opts.skeleton.models[modelId]?.fields[fieldName];
        const sem = fieldDesc?.semantics;
        if (
          !sem ||
          (sem.kind !== "document" && sem.kind !== "documentList") ||
          !sem.uploadPort
        ) {
          return {
            ok: false,
            body: {
              errorCode: "NOT_A_DOCUMENT_FIELD",
              message: `Field '${modelId}.${fieldName}' has no document uploadPort`
            }
          };
        }
        const bytes = new TextEncoder().encode(contentText);
        if (sem.maxBytes !== undefined && bytes.byteLength > sem.maxBytes) {
          return {
            ok: false,
            body: {
              errorCode: "BLOB_TOO_LARGE",
              message: `Upload exceeds maxBytes (${sem.maxBytes})`
            }
          };
        }
        if (
          sem.allowedMimeTypes &&
          sem.allowedMimeTypes.length > 0 &&
          !sem.allowedMimeTypes.map((m) => m.toLowerCase()).includes(mimeType.toLowerCase())
        ) {
          return {
            ok: false,
            body: {
              errorCode: "BLOB_MIME_FORBIDDEN",
              message: `MIME '${mimeType}' is not permitted`
            }
          };
        }
        const staged = (await this.opts.effects.emit(
          sem.uploadPort,
          { __binaryUpload: true, filename, mimeType, bytes },
          {
            moduleId: this.opts.skeleton.moduleId,
            modelId,
            aggregateId: "mcp-upload",
            version: 0,
            principalSubject: "mcp-agent",
            timestamp: new Date().toISOString()
          }
        )) as JsonObj;

        const curModel = (this.opts.store.getSnapshot().bundle[modelId] as JsonObj | undefined) ?? {};
        const nextVal =
          sem.kind === "documentList"
            ? [...(Array.isArray(curModel[fieldName]) ? (curModel[fieldName] as unknown[]) : []), staged]
            : staged;

        await this.opts.machine.dispatch({
          bindingId: "__PATCH_MODEL__",
          payload: { model: modelId, patch: { [fieldName]: nextVal } }
        });
        return {
          ok: true,
          body: {
            documentRef: staged,
            surface: this.inspectAgentSnapshot()
          }
        };
      }

      case "usm_set_locale": {
        const loc = String(args["locale"] ?? "").trim();
        if (this.opts.i18nCatalogs && !Object.hasOwn(this.opts.i18nCatalogs, loc)) {
          return {
            ok: false,
            body: {
              errorCode: "UNSUPPORTED_LOCALE",
              message: `Locale '${loc}' is not defined in configured i18nCatalogs`
            }
          };
        }
        this.setLocale(loc || "de");
        return {
          ok: true,
          body: {
            locale: this.currentLocale,
            surface: this.inspectAgentSnapshot()
          }
        };
      }

      default:
        return {
          ok: false,
          body: { errorCode: "UNKNOWN_TOOL", message: `Unknown MCP tool '${name}'` }
        };
    }
  }
}
