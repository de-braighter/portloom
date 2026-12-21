import type { DispatchPort, EffectOutPort } from "../../kernel/ports.js";
import type {
  CompiledFieldDescriptor,
  CompiledFieldSemantics,
  JsonObj
} from "../../kernel/skeleton-types.js";
import type { FrontendStoreSnapshot, ReactiveSnapshotStore } from "./reactive-snapshot-store.js";
import type {
  DesignSystemRegistry,
  ProjectedFieldNode,
  ProjectedSurfaceNode,
  ProjectedTriggerNode,
  SurfaceProjector
} from "./surface-projector.js";

export interface WebDomDesignSystemOptions {
  readonly doc?: Document;
  readonly machine: DispatchPort;
  readonly store: ReactiveSnapshotStore;
  readonly projector: SurfaceProjector;
  readonly effects?: EffectOutPort;
  readonly messages?: Readonly<Record<string, string>>;
  readonly autocompleteDebounceMs?: number;
}

export interface LookupOption {
  readonly value: string;
  readonly label: string;
}

export const USM_WEB_DESIGN_SYSTEM_CSS = `
:root {
  --usm-bg: #f4f6f9;
  --usm-surface: #ffffff;
  --usm-border: #d8dee9;
  --usm-text: #182230;
  --usm-muted: #526071;
  --usm-primary: #0f52ba;
  --usm-primary-hover: #0b3d8c;
  --usm-danger: #b42318;
  --usm-danger-hover: #912018;
  --usm-success-bg: #ecfdf3;
  --usm-success-fg: #027a48;
  --usm-warn-bg: #fffaeb;
  --usm-warn-fg: #b54708;
  --usm-err-bg: #fef3f2;
  --usm-err-fg: #b42318;
  --usm-radius: 8px;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  background: var(--usm-bg);
  color: var(--usm-text);
  line-height: 1.45;
}
.usm-workspace {
  max-width: 1320px;
  margin: 0 auto;
  padding: 20px 24px 48px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.usm-workspace-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  background: var(--usm-surface);
  border: 1px solid var(--usm-border);
  border-radius: var(--usm-radius);
  padding: 14px 20px;
}
.usm-workspace-title {
  margin: 0;
  font-size: 1.15rem;
  font-weight: 700;
}
.usm-workspace-body {
  display: grid;
  grid-template-columns: 1fr;
  gap: 16px;
  align-items: start;
}
.usm-workspace-body.has-detail {
  grid-template-columns: minmax(0, 1.35fr) minmax(340px, 1fr);
}
.usm-card {
  background: var(--usm-surface);
  border: 1px solid var(--usm-border);
  border-radius: var(--usm-radius);
  padding: 18px 20px;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
}
.usm-action-bar {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: center;
}
.usm-btn {
  appearance: none;
  border-radius: 6px;
  padding: 8px 14px;
  font-size: 0.9rem;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid var(--usm-border);
  background: var(--usm-surface);
  color: var(--usm-text);
  transition: background 0.12s, opacity 0.12s;
}
.usm-btn-primary {
  background: var(--usm-primary);
  border-color: var(--usm-primary);
  color: #ffffff;
}
.usm-btn-primary:hover:not(:disabled) { background: var(--usm-primary-hover); }
.usm-btn-destructive {
  background: var(--usm-danger);
  border-color: var(--usm-danger);
  color: #ffffff;
}
.usm-btn-destructive:hover:not(:disabled) { background: var(--usm-danger-hover); }
.usm-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.usm-filter-bar {
  display: flex;
  gap: 12px;
  align-items: center;
  margin-bottom: 14px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--usm-border);
}
.usm-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.92rem;
}
.usm-table th {
  text-align: left;
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--usm-muted);
  padding: 10px 12px;
  border-bottom: 1px solid var(--usm-border);
}
.usm-table td {
  padding: 11px 12px;
  border-bottom: 1px solid #eef1f6;
}
.usm-table tbody tr.clickable { cursor: pointer; }
.usm-table tbody tr.clickable:hover { background: #f8fafd; }
.usm-badge {
  display: inline-block;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 0.76rem;
  font-weight: 700;
}
.usm-badge-SUBMITTED { background: #eff8ff; color: #175cd3; }
.usm-badge-APPROVED, .usm-badge-ACTIVE { background: var(--usm-success-bg); color: var(--usm-success-fg); }
.usm-badge-REJECTED { background: var(--usm-err-bg); color: var(--usm-err-fg); }
.usm-dl {
  display: grid;
  grid-template-columns: minmax(130px, 170px) 1fr;
  gap: 10px 14px;
  margin: 0 0 16px;
}
.usm-dl dt {
  color: var(--usm-muted);
  font-size: 0.86rem;
  font-weight: 600;
}
.usm-dl dd {
  margin: 0;
  font-size: 0.94rem;
  font-weight: 500;
  word-break: break-word;
}
.usm-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.usm-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.usm-field-checkbox {
  flex-direction: row;
  align-items: center;
  gap: 9px;
}
.usm-label {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--usm-text);
}
.usm-req { color: var(--usm-danger); margin-left: 3px; }
.usm-input, .usm-select, .usm-textarea {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--usm-border);
  border-radius: 6px;
  font-size: 0.92rem;
  font-family: inherit;
  color: var(--usm-text);
  background: #ffffff;
}
.usm-input[aria-invalid="true"], .usm-textarea[aria-invalid="true"], .usm-select[aria-invalid="true"] {
  border-color: var(--usm-danger);
  background: #fffbfa;
}
.usm-field-error {
  color: var(--usm-err-fg);
  font-size: 0.8rem;
  font-weight: 500;
}
.usm-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.48);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  z-index: 100;
}
.usm-dialog {
  background: var(--usm-surface);
  border-radius: 10px;
  width: min(920px, 100%);
  max-height: 90vh;
  overflow-y: auto;
  padding: 22px 24px;
  box-shadow: 0 20px 40px rgba(15, 23, 42, 0.24);
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.usm-fieldset {
  border: 1px solid var(--usm-border);
  border-radius: 8px;
  padding: 12px 14px;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: #fbfcfe;
}
.usm-fieldset > legend {
  font-size: 0.85rem;
  font-weight: 700;
  color: var(--usm-text);
  padding: 0 6px;
}
.usm-kv-row {
  display: grid;
  grid-template-columns: minmax(140px, 1fr) minmax(120px, 1fr) auto;
  gap: 8px;
  align-items: center;
}
.usm-mini-dl {
  display: grid;
  grid-template-columns: minmax(120px, 180px) 1fr;
  gap: 4px 12px;
  margin: 0;
  font-size: 0.85rem;
}
.usm-mini-dl dt {
  color: var(--usm-muted);
  font-weight: 600;
}
.usm-mini-dl dd {
  margin: 0;
}
.usm-dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--usm-border);
}
.usm-steps-nav {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}
.usm-step-pill {
  padding: 4px 11px;
  border-radius: 999px;
  font-size: 0.8rem;
  font-weight: 600;
  background: #eef2f6;
  color: var(--usm-muted);
}
.usm-step-pill.active {
  background: var(--usm-primary);
  color: #ffffff;
}
.usm-subtable {
  width: 100%;
  border-collapse: collapse;
  margin-top: 4px;
}
.usm-subtable th, .usm-subtable td {
  padding: 6px;
  border-bottom: 1px solid #eef1f6;
  font-size: 0.85rem;
}
.usm-toast-bar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.usm-toast {
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 0.86rem;
  font-weight: 600;
  background: var(--usm-success-bg);
  color: var(--usm-success-fg);
  border: 1px solid #a6f4c5;
}
.usm-problem-banner {
  padding: 10px 14px;
  border-radius: 6px;
  background: var(--usm-err-bg);
  color: var(--usm-err-fg);
  border: 1px solid #fecdca;
  font-size: 0.88rem;
  font-weight: 600;
}
.usm-doc-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.usm-doc-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border: 1px solid var(--usm-border);
  border-radius: 6px;
  background: #f8fafc;
  font-size: 0.85rem;
}
.usm-doc-scan-CLEAN { background: var(--usm-success-bg); color: var(--usm-success-fg); }
.usm-doc-scan-PENDING_SCAN { background: var(--usm-warn-bg); color: var(--usm-warn-fg); }
.usm-doc-scan-QUARANTINED { background: var(--usm-err-bg); color: var(--usm-err-fg); }
`;

export interface DomUploadFileLike {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly arrayBuffer?: () => Promise<ArrayBuffer>;
  readonly bytes?: Uint8Array;
}

function formatByteSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
}

const BUILTIN_FALLBACK_MESSAGES: Readonly<Record<string, string>> = {
  "common.yes": "Ja",
  "common.no": "Nein",
  "common.docsShort": "Dok.",
  "common.itemsShort": "Pos.",
  "common.keyPlaceholder": "Schlüssel…",
  "common.valuePlaceholder": "Wert…"
};

export function humanizeKey(i18nKey: string, messages?: Readonly<Record<string, string>>): string {
  if (messages && Object.hasOwn(messages, i18nKey)) {
    return messages[i18nKey]!;
  }
  if (Object.hasOwn(BUILTIN_FALLBACK_MESSAGES, i18nKey)) {
    return BUILTIN_FALLBACK_MESSAGES[i18nKey]!;
  }
  const parts = i18nKey.split(".");
  const raw = parts.at(-1) === "label" && parts.length >= 2 ? parts.at(-2)! : parts.at(-1)!;
  return raw
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase());
}

export class WebDomDesignSystemAdapter {
  private readonly doc: Document;
  private readonly lookupCache = new Map<string, readonly LookupOption[]>();
  private readonly lookupInFlight = new Set<string>();
  private readonly resolvedLabels = new Map<string, string>();
  private readonly autocompleteQueries = new Map<string, string>();
  private readonly autocompleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private activeMessages?: Readonly<Record<string, string>>;
  private renderNow?: () => void;
  private unsubscribe?: () => void;

  constructor(private readonly opts: WebDomDesignSystemOptions) {
    const doc = opts.doc ?? globalThis.document;
    if (!doc) {
      throw new Error("WebDomDesignSystemAdapter requires a DOM Document instance");
    }
    this.doc = doc;
    this.activeMessages = opts.messages;
  }

  setMessages(messages: Readonly<Record<string, string>> | undefined): void {
    this.activeMessages = messages;
    this.renderNow?.();
  }

  createRegistry(): DesignSystemRegistry<HTMLElement> {
    const d = this.doc;
    const t = (key: string): string => humanizeKey(key, this.activeMessages);

    return {
      Workspace: (node, regions) => {
        const root = d.createElement("main");
        root.className = "usm-workspace";

        const snap = this.opts.store.getSnapshot();
        if (snap.lastProblemCode) {
          root.appendChild(this.createRegistry().FeedbackRegion(snap));
        }
        if (snap.notifications.length > 0) {
          const toastBar = d.createElement("div");
          toastBar.className = "usm-toast-bar";
          toastBar.setAttribute("role", "status");
          const latest = snap.notifications.at(-1)!;
          const toast = d.createElement("div");
          toast.className = "usm-toast";
          toast.textContent = t(latest.key);
          toastBar.appendChild(toast);
          root.appendChild(toastBar);
        }

        if (regions["header"]) {
          const hdr = d.createElement("header");
          hdr.className = "usm-workspace-header";
          const title = d.createElement("h1");
          title.className = "usm-workspace-title";
          title.textContent = t(node.id ?? "Workspace");
          hdr.appendChild(title);
          hdr.appendChild(regions["header"]);
          root.appendChild(hdr);
        }

        const body = d.createElement("div");
        body.className = regions["detail"] ? "usm-workspace-body has-detail" : "usm-workspace-body";
        if (regions["primary"]) body.appendChild(regions["primary"]);
        if (regions["detail"]) body.appendChild(regions["detail"]);
        for (const [key, el] of Object.entries(regions)) {
          if (key !== "header" && key !== "primary" && key !== "detail") {
            body.appendChild(el);
          }
        }
        root.appendChild(body);
        return root;
      },

      Dialog: (node, content, triggers) => {
        const backdrop = d.createElement("div");
        backdrop.className = "usm-backdrop";

        const dlg = d.createElement("section");
        dlg.className = "usm-dialog";
        dlg.setAttribute("role", "dialog");
        dlg.setAttribute("aria-modal", "true");
        if (node.id) dlg.setAttribute("data-dialog-id", node.id);

        const h2 = d.createElement("h2");
        h2.className = "usm-workspace-title";
        h2.textContent = t(node.id ?? "Dialog");
        dlg.appendChild(h2);

        if (content) dlg.appendChild(content);

        if (triggers.length > 0) {
          const footer = d.createElement("footer");
          footer.className = "usm-dialog-footer";
          for (const btn of triggers) footer.appendChild(btn);
          dlg.appendChild(footer);
        }

        backdrop.appendChild(dlg);
        return backdrop;
      },

      Sheet: (node, content, triggers) =>
        this.createRegistry().Dialog(node, content, triggers),

      Section: (_node, content) => {
        const sec = d.createElement("section");
        sec.className = "usm-card";
        if (content) sec.appendChild(content);
        return sec;
      },

      Steps: (node, activeStepContent, triggers) => {
        const wrap = d.createElement("div");
        if (node.stepStates && node.stepStates.length > 0) {
          const nav = d.createElement("nav");
          nav.className = "usm-steps-nav";
          nav.setAttribute("aria-label", "Steps");
          node.stepStates.forEach((st, idx) => {
            const pill = d.createElement("span");
            pill.className = st === node.activeStepState ? "usm-step-pill active" : "usm-step-pill";
            pill.textContent = `${idx + 1}. ${t(st.split(".").at(-1) ?? st)}`;
            nav.appendChild(pill);
          });
          wrap.appendChild(nav);
        }
        if (activeStepContent) wrap.appendChild(activeStepContent);
        if (triggers.length > 0) {
          const footer = d.createElement("footer");
          footer.className = "usm-dialog-footer";
          for (const btn of triggers) footer.appendChild(btn);
          wrap.appendChild(footer);
        }
        return wrap;
      },

      Collection: (node) => {
        const card = d.createElement("section");
        card.className = "usm-card";

        if (node.filterFields && node.filterFields.length > 0) {
          const filterBar = d.createElement("div");
          filterBar.className = "usm-filter-bar";
          const filterIntentId = node.filterIntent ?? "FILTER_CHANGED";
          for (const ff of node.filterFields) {
            const lbl = d.createElement("label");
            lbl.className = "usm-label";
            lbl.textContent = `${t(ff.labelKey)}: `;

            if (ff.enumValues && ff.enumValues.length > 0) {
              const sel = d.createElement("select");
              sel.className = "usm-select";
              sel.style.width = "auto";
              sel.setAttribute("data-usm-focus-key", `filter.${ff.name}`);
              const allOpt = d.createElement("option");
              allOpt.value = "";
              allOpt.textContent = t("common.all");
              sel.appendChild(allOpt);
              for (const ev of ff.enumValues) {
                const opt = d.createElement("option");
                opt.value = String(ev);
                opt.textContent = String(ev);
                if (String(ff.value ?? "") === String(ev)) opt.selected = true;
                sel.appendChild(opt);
              }
              sel.addEventListener("change", () => {
                void this.opts.machine.dispatch({
                  bindingId: filterIntentId,
                  payload: { [ff.name]: sel.value || undefined }
                });
              });
              lbl.appendChild(sel);
            } else {
              const inp = d.createElement("input");
              inp.className = "usm-input";
              inp.style.width = "140px";
              const isNum = ff.kind === "number" || ff.kind === "integer";
              inp.type = isNum ? "number" : "text";
              inp.value = ff.value === undefined || ff.value === null ? "" : String(ff.value);
              inp.setAttribute("data-usm-focus-key", `filter.${ff.name}`);
              inp.addEventListener("change", () => {
                const parsed =
                  inp.value.trim() === ""
                    ? undefined
                    : isNum
                      ? Number(inp.value)
                      : inp.value.trim();
                void this.opts.machine.dispatch({
                  bindingId: filterIntentId,
                  payload: { [ff.name]: parsed }
                });
              });
              lbl.appendChild(inp);
            }
            filterBar.appendChild(lbl);
          }
          card.appendChild(filterBar);
        }

        const table = d.createElement("table");
        table.className = "usm-table";
        const thead = d.createElement("thead");
        const headRow = d.createElement("tr");
        for (const col of node.columns ?? []) {
          const th = d.createElement("th");
          th.textContent = t(col);
          headRow.appendChild(th);
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = d.createElement("tbody");
        const rows = node.rows ?? [];
        if (rows.length === 0) {
          const emptyTr = d.createElement("tr");
          const emptyTd = d.createElement("td");
          emptyTd.colSpan = Math.max(1, (node.columns ?? []).length);
          emptyTd.textContent = t("common.emptyCollection");
          emptyTd.style.color = "var(--usm-muted)";
          emptyTr.appendChild(emptyTd);
          tbody.appendChild(emptyTr);
        } else {
          for (const row of rows) {
            const tr = d.createElement("tr");
            if (node.rowIntent) {
              tr.className = "clickable";
              tr.tabIndex = 0;
              const fireRow = (): void => {
                void this.opts.machine.dispatch({
                  bindingId: node.rowIntent!,
                  payload: { value: row["id"] }
                });
              };
              tr.addEventListener("click", fireRow);
              tr.addEventListener("keydown", (ev) => {
                if (ev.key === "Enter" || ev.key === " ") {
                  ev.preventDefault();
                  fireRow();
                }
              });
            }
            for (const col of node.columns ?? []) {
              const td = d.createElement("td");
              const sem = node.columnSemantics?.[col];
              td.appendChild(this.formatDisplayValue(col, row[col], row, sem));
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
          }
        }
        table.appendChild(tbody);
        card.appendChild(table);
        return card;
      },

      ReadView: (node, triggers) => {
        const card = d.createElement("section");
        card.className = "usm-card";

        const snap = this.opts.store.getSnapshot();
        const modelRow = (node.model ? (snap.bundle[node.model] as JsonObj | undefined) : undefined) ?? {};
        const groups =
          node.groups && node.groups.length > 0
            ? node.groups
            : [{ id: "details", fields: (node.fields ?? []).filter((f) => f.visible) }];

        for (const grp of groups) {
          const dl = d.createElement("dl");
          dl.className = "usm-dl";
          for (const f of grp.fields) {
            const dt = d.createElement("dt");
            dt.textContent = t(f.labelKey);
            const dd = d.createElement("dd");
            dd.appendChild(this.formatDisplayValue(f.name, f.value, modelRow, f.semantics, true));
            dl.appendChild(dt);
            dl.appendChild(dd);
          }
          card.appendChild(dl);
        }

        if (triggers.length > 0) {
          const bar = d.createElement("div");
          bar.className = "usm-action-bar";
          for (const btn of triggers) bar.appendChild(btn);
          card.appendChild(bar);
        }
        return card;
      },

      Form: (_node, fields, triggers) => {
        const form = d.createElement("form");
        form.className = "usm-form";
        form.addEventListener("submit", (e) => e.preventDefault());
        for (const fEl of fields) form.appendChild(fEl);
        if (triggers.length > 0) {
          const bar = d.createElement("div");
          bar.className = "usm-action-bar";
          for (const btn of triggers) bar.appendChild(btn);
          form.appendChild(bar);
        }
        return form;
      },

      Field: (field, modelId) => {
        const focusKey = `${modelId}.${field.name}`;
        const wrap = d.createElement("div");
        wrap.className =
          field.kind === "boolean" ? "usm-field usm-field-checkbox" : "usm-field";
        wrap.setAttribute("data-field-name", field.name);

        const inputId = `usm-input-${modelId}-${field.name}`;
        const label = d.createElement("label");
        label.className = "usm-label";
        label.htmlFor = inputId;
        label.textContent = t(field.labelKey);
        if (field.required) {
          const req = d.createElement("span");
          req.className = "usm-req";
          req.textContent = "*";
          label.appendChild(req);
        }

        const dispatchPatch = (nextVal: unknown): void => {
          void this.opts.machine.dispatch({
            bindingId: "__PATCH_MODEL__",
            payload: { model: modelId, patch: { [field.name]: nextVal } }
          });
        };

        let control: HTMLElement;

        if (field.kind === "boolean") {
          const cb = d.createElement("input");
          cb.type = "checkbox";
          cb.id = inputId;
          cb.checked = Boolean(field.value);
          cb.disabled = !field.editable;
          cb.setAttribute("data-usm-focus-key", focusKey);
          cb.addEventListener("change", () => dispatchPatch(cb.checked));
          wrap.appendChild(cb);
          wrap.appendChild(label);
          control = cb;
        } else if (field.kind === "document" || field.kind === "documentList") {
          const isList = field.kind === "documentList";
          const sem = field.semantics;
          wrap.appendChild(label);

          const docsContainer = d.createElement("div");
          docsContainer.className = "usm-doc-list";
          docsContainer.setAttribute("data-usm-doc-slot", `${modelId}.${field.name}`);

          const currentDocs: readonly JsonObj[] = isList
            ? Array.isArray(field.value)
              ? (field.value as readonly JsonObj[])
              : []
            : field.value && typeof field.value === "object" && !Array.isArray(field.value)
              ? [field.value as JsonObj]
              : [];

          for (const docRef of currentDocs) {
            const blobId = String(docRef["blobId"] ?? "");
            const fname = String(docRef["filename"] ?? blobId);
            const sizeBytes = Number(docRef["sizeBytes"] ?? 0);
            const sha = String(docRef["sha256"] ?? "");
            const scanSt = String(docRef["scanStatus"] ?? "CLEAN");
            const worm = Boolean(docRef["wormLocked"]);

            const card = d.createElement("div");
            card.className = "usm-doc-card";
            card.setAttribute("data-usm-doc-blob", blobId);

            const infoSpan = d.createElement("span");
            infoSpan.textContent = `${fname} (${formatByteSize(sizeBytes)} · sha256:${sha.slice(0, 8)}${worm ? " · WORM" : ""})`;
            card.appendChild(infoSpan);

            const badge = d.createElement("span");
            badge.className = `usm-badge usm-doc-scan-${scanSt}`;
            badge.textContent = scanSt;
            card.appendChild(badge);

            if (sem?.downloadPort && this.opts.effects) {
              const dlBtn = d.createElement("button");
              dlBtn.type = "button";
              dlBtn.className = "usm-btn";
              dlBtn.disabled = scanSt !== "CLEAN";
              dlBtn.setAttribute("data-usm-doc-download", blobId);
              dlBtn.textContent = t("common.download");
              dlBtn.addEventListener("click", () => {
                const snapBundle = this.opts.store.getSnapshot().bundle;
                const ownerObj = (snapBundle[modelId] as JsonObj | undefined) ?? {};
                const aggId = String(ownerObj["id"] ?? "");
                void this.opts.effects!.emit(
                  sem.downloadPort!,
                  {},
                  {
                    moduleId: "ui-doc",
                    modelId,
                    aggregateId: aggId || blobId,
                    version: 0,
                    principalSubject: "ui",
                    timestamp: new Date().toISOString(),
                    params: { ...(aggId ? { id: aggId } : {}), blobId }
                  }
                );
              });
              card.appendChild(dlBtn);
            }

            if (field.editable && !worm) {
              const rmBtn = d.createElement("button");
              rmBtn.type = "button";
              rmBtn.className = "usm-btn";
              rmBtn.setAttribute("data-usm-doc-remove", blobId);
              rmBtn.textContent = "✕";
              rmBtn.addEventListener("click", () => {
                if (isList) {
                  dispatchPatch(currentDocs.filter((it) => it["blobId"] !== blobId));
                } else {
                  dispatchPatch(null);
                }
              });
              card.appendChild(rmBtn);
            }

            docsContainer.appendChild(card);
          }
          wrap.appendChild(docsContainer);

          const fileInp = d.createElement("input");
          fileInp.type = "file";
          fileInp.className = "usm-input";
          fileInp.id = inputId;
          fileInp.disabled = !field.editable || !sem?.uploadPort;
          if (isList) {
            fileInp.setAttribute("multiple", "multiple");
          }
          if (sem?.allowedMimeTypes && sem.allowedMimeTypes.length > 0) {
            fileInp.setAttribute("accept", sem.allowedMimeTypes.join(","));
          }
          fileInp.setAttribute("data-usm-doc-input", `${modelId}.${field.name}`);
          fileInp.setAttribute("data-usm-focus-key", focusKey);

          fileInp.addEventListener("change", () => {
            const rawFiles = (fileInp as unknown as { readonly files?: ArrayLike<DomUploadFileLike> })
              .files;
            if (!rawFiles || rawFiles.length === 0 || !sem?.uploadPort || !this.opts.effects) {
              return;
            }
            const fileList = Array.from(rawFiles);
            void (async () => {
              const newlyStaged: JsonObj[] = [];
              for (const f of fileList) {
                if (sem.maxBytes !== undefined && f.size > sem.maxBytes) {
                  this.opts.store.recordServerProblem(modelId, "BLOB_TOO_LARGE", [
                    { field: field.name, errorKey: `${modelId}.${field.name}.tooLarge` }
                  ]);
                  return;
                }
                if (
                  sem.allowedMimeTypes &&
                  sem.allowedMimeTypes.length > 0 &&
                  !sem.allowedMimeTypes
                    .map((m) => m.toLowerCase())
                    .includes(f.type.toLowerCase())
                ) {
                  this.opts.store.recordServerProblem(modelId, "BLOB_MIME_FORBIDDEN", [
                    { field: field.name, errorKey: `${modelId}.${field.name}.mimeForbidden` }
                  ]);
                  return;
                }
                const bytes = f.bytes
                  ? f.bytes
                  : typeof f.arrayBuffer === "function"
                    ? new Uint8Array(await f.arrayBuffer())
                    : new Uint8Array(0);
                const staged = (await this.opts.effects!.emit(
                  sem.uploadPort!,
                  {
                    __binaryUpload: true,
                    filename: f.name,
                    mimeType: f.type || "application/octet-stream",
                    bytes
                  },
                  {
                    moduleId: "ui-doc",
                    modelId,
                    aggregateId: "upload",
                    version: 0,
                    principalSubject: "ui",
                    timestamp: new Date().toISOString()
                  }
                )) as JsonObj;
                newlyStaged.push(staged);
              }
              if (newlyStaged.length > 0) {
                dispatchPatch(isList ? [...currentDocs, ...newlyStaged] : newlyStaged[0]);
              }
            })();
          });

          wrap.appendChild(fileInp);
          control = fileInp;
        } else if (
          (field.semantics?.kind === "autocomplete" ||
            (field.semantics?.kind === "lookup" && Boolean(field.semantics.searchParam))) &&
          field.semantics?.searchPort
        ) {
          const sem = field.semantics;
          const fieldKey = `${modelId}.${field.name}`;
          const currentQuery = this.autocompleteQueries.get(fieldKey) ?? "";
          const minChars = sem.minChars ?? 0;
          const isBlocked = Boolean(field.lookupBlockedByMissingParent);

          const searchInp = d.createElement("input");
          searchInp.type = "search";
          searchInp.className = "usm-input";
          searchInp.placeholder = isBlocked
            ? t("common.selectParentFirst")
            : t("common.typeToSearch");
          searchInp.value = currentQuery;
          searchInp.disabled = !field.editable || isBlocked;
          searchInp.setAttribute("data-usm-autocomplete-input", fieldKey);
          searchInp.setAttribute("data-usm-focus-key", `${focusKey}__query`);

          const buildAutoPayload = (qText: string): JsonObj => {
            const p: JsonObj = { ...(field.lookupFilterParams ?? {}) };
            const sParam = sem.searchParam ?? "q";
            if (qText.trim() !== "") {
              p[sParam] = qText.trim();
            }
            p["pageSize"] = sem.limit ?? 20;
            return p;
          };

          searchInp.addEventListener("input", () => {
            const nextQ = searchInp.value;
            this.autocompleteQueries.set(fieldKey, nextQ);
            const prevTimer = this.autocompleteTimers.get(fieldKey);
            if (prevTimer) clearTimeout(prevTimer);

            const fire = () => {
              this.autocompleteTimers.delete(fieldKey);
              if (nextQ.trim().length >= minChars && !isBlocked) {
                this.ensureLookupLoaded(sem, buildAutoPayload(nextQ), true);
              } else {
                this.opts.store.setPortPending(`__autocomplete_q_${fieldKey}`, false);
              }
            };

            const debounceMs = this.opts.autocompleteDebounceMs ?? 0;
            if (debounceMs > 0) {
              this.autocompleteTimers.set(fieldKey, setTimeout(fire, debounceMs));
            } else {
              fire();
            }
          });

          const sel = d.createElement("select");
          sel.className = "usm-select";
          sel.id = inputId;
          sel.disabled = !field.editable || isBlocked;
          sel.setAttribute("data-usm-autocomplete-select", fieldKey);
          sel.setAttribute("data-usm-focus-key", focusKey);

          const placeholder = d.createElement("option");
          placeholder.value = "";
          placeholder.textContent = isBlocked
            ? `— ${t("common.selectParentFirst")} —`
            : currentQuery.trim().length < minChars
              ? `— ${t("common.typeToSearch")} —`
              : `— ${t("common.pleaseSelect")} —`;
          sel.appendChild(placeholder);

          let options: readonly LookupOption[] = [];
          if (!isBlocked && currentQuery.trim().length >= minChars) {
            const autoPayload = buildAutoPayload(currentQuery);
            const cacheKey = this.buildLookupCacheKey(sem.searchPort!, autoPayload);
            this.ensureLookupLoaded(sem, autoPayload);
            options = this.lookupCache.get(cacheKey) ?? [];
          }

          const selectedValStr =
            field.value === undefined || field.value === null ? "" : String(field.value);
          if (selectedValStr && !options.some((o) => o.value === selectedValStr)) {
            const remembered =
              this.resolvedLabels.get(`${sem.searchPort}::${selectedValStr}`) ?? selectedValStr;
            const currentOpt = d.createElement("option");
            currentOpt.value = selectedValStr;
            currentOpt.textContent = remembered;
            currentOpt.selected = true;
            sel.appendChild(currentOpt);
          }

          for (const optItem of options) {
            const opt = d.createElement("option");
            opt.value = optItem.value;
            opt.textContent = optItem.label;
            if (selectedValStr === optItem.value) opt.selected = true;
            sel.appendChild(opt);
          }
          sel.addEventListener("change", () => dispatchPatch(sel.value));

          wrap.appendChild(label);
          wrap.appendChild(searchInp);
          wrap.appendChild(sel);
          control = sel;
        } else if (field.semantics?.kind === "lookup" && field.semantics.searchPort) {
          const isBlocked = Boolean(field.lookupBlockedByMissingParent);
          const lookupPayload: JsonObj = {
            ...(field.lookupFilterParams ?? {}),
            ...(field.semantics.limit ? { pageSize: field.semantics.limit } : {})
          };
          const cacheKey = this.buildLookupCacheKey(field.semantics.searchPort, lookupPayload);
          if (!isBlocked) {
            this.ensureLookupLoaded(field.semantics, lookupPayload);
          }
          const sel = d.createElement("select");
          sel.className = "usm-select";
          sel.id = inputId;
          sel.disabled = !field.editable || isBlocked;
          sel.setAttribute("data-usm-focus-key", focusKey);

          const placeholder = d.createElement("option");
          placeholder.value = "";
          placeholder.textContent = isBlocked
            ? `— ${t("common.selectParentFirst")} —`
            : `— ${t("common.pleaseSelect")} —`;
          sel.appendChild(placeholder);

          const options = isBlocked ? [] : (this.lookupCache.get(cacheKey) ?? []);
          for (const optItem of options) {
            const opt = d.createElement("option");
            opt.value = optItem.value;
            opt.textContent = optItem.label;
            if (String(field.value ?? "") === optItem.value) opt.selected = true;
            sel.appendChild(opt);
          }
          sel.addEventListener("change", () => dispatchPatch(sel.value));
          wrap.appendChild(label);
          wrap.appendChild(sel);
          control = sel;
        } else if (field.enumValues && field.enumValues.length > 0) {
          const sel = d.createElement("select");
          sel.className = "usm-select";
          sel.id = inputId;
          sel.disabled = !field.editable;
          sel.setAttribute("data-usm-focus-key", focusKey);

          const placeholder = d.createElement("option");
          placeholder.value = "";
          placeholder.textContent = `— ${t("common.pleaseSelect")} —`;
          sel.appendChild(placeholder);

          for (const ev of field.enumValues) {
            const opt = d.createElement("option");
            opt.value = String(ev);
            opt.textContent = String(ev);
            if (String(field.value ?? "") === String(ev)) opt.selected = true;
            sel.appendChild(opt);
          }
          sel.addEventListener("change", () => dispatchPatch(sel.value));
          wrap.appendChild(label);
          wrap.appendChild(sel);
          control = sel;
        } else if (
          field.kind === "object" &&
          ((field.subFields && Object.keys(field.subFields).length > 0) || field.additionalProperties)
        ) {
          const fieldset = this.renderStructuredObjectEditor(
            t(field.labelKey),
            field.value,
            field.subFields,
            field.additionalProperties,
            field.editable,
            focusKey,
            dispatchPatch
          );
          wrap.appendChild(fieldset);
          control = fieldset;
        } else if (
          field.kind === "multiline" ||
          field.kind === "markdown" ||
          (field.maxLength !== undefined && field.maxLength >= 200)
        ) {
          const ta = d.createElement("textarea");
          ta.className = "usm-textarea";
          ta.id = inputId;
          ta.rows = 3;
          ta.value = field.value === undefined || field.value === null ? "" : String(field.value);
          ta.disabled = !field.editable;
          ta.setAttribute("data-usm-focus-key", focusKey);
          ta.addEventListener("input", () => dispatchPatch(ta.value));
          wrap.appendChild(label);
          wrap.appendChild(ta);
          control = ta;
        } else {
          const inp = d.createElement("input");
          inp.className = "usm-input";
          inp.id = inputId;
          const isNumeric =
            field.kind === "number" || field.kind === "integer" || field.kind === "money";
          inp.type = isNumeric ? "number" : "text";
          if (field.minimum !== undefined) inp.min = String(field.minimum);
          if (field.maximum !== undefined) inp.max = String(field.maximum);
          if (field.kind === "integer") inp.step = "1";
          inp.value = field.value === undefined || field.value === null ? "" : String(field.value);
          inp.disabled = !field.editable;
          inp.setAttribute("data-usm-focus-key", focusKey);
          inp.addEventListener("input", () => {
            if (isNumeric) {
              dispatchPatch(inp.value === "" ? undefined : Number(inp.value));
            } else {
              dispatchPatch(inp.value);
            }
          });
          wrap.appendChild(label);
          wrap.appendChild(inp);
          control = inp;
        }

        if (!field.valid) {
          control.setAttribute("aria-invalid", "true");
          for (const errKey of field.errors) {
            const errEl = d.createElement("div");
            errEl.className = "usm-field-error";
            errEl.textContent = t(errKey);
            wrap.appendChild(errEl);
          }
        }
        return wrap;
      },

      CompositeList: (field, modelId) => {
        const wrap = d.createElement("div");
        wrap.className = "usm-field";
        const lbl = d.createElement("div");
        lbl.className = "usm-label";
        lbl.textContent = t(field.labelKey);
        wrap.appendChild(lbl);

        const itemProps: Readonly<Record<string, CompiledFieldDescriptor>> = field.itemFields ?? {};
        const subCols = Object.values(itemProps);

        // Primitive list (e.g. string[] or number[]) when itemProps has no sub-columns
        if (subCols.length === 0) {
          const itemDesc = field.itemDescriptor;
          const isNumItem = itemDesc?.type === "number" || itemDesc?.type === "integer";
          const primValues: unknown[] = Array.isArray(field.value) ? [...field.value] : [];
          const commitPrims = (nextVals: unknown[]): void => {
            void this.opts.machine.dispatch({
              bindingId: "__PATCH_MODEL__",
              payload: { model: modelId, patch: { [field.name]: nextVals } }
            });
          };
          for (let idx = 0; idx < primValues.length; idx++) {
            const rowDiv = d.createElement("div");
            rowDiv.style.display = "flex";
            rowDiv.style.gap = "8px";
            rowDiv.style.alignItems = "center";
            if (itemDesc?.enumValues && itemDesc.enumValues.length > 0) {
              const sel = d.createElement("select");
              sel.className = "usm-select";
              sel.disabled = !field.editable;
              sel.setAttribute("data-usm-focus-key", `${modelId}.${field.name}[${idx}]`);
              for (const ev of itemDesc.enumValues) {
                const opt = d.createElement("option");
                opt.value = String(ev);
                opt.textContent = String(ev);
                if (String(primValues[idx] ?? "") === String(ev)) opt.selected = true;
                sel.appendChild(opt);
              }
              sel.addEventListener("change", () => {
                const copy = [...primValues];
                copy[idx] = sel.value;
                commitPrims(copy);
              });
              rowDiv.appendChild(sel);
            } else {
              const inp = d.createElement("input");
              inp.className = "usm-input";
              inp.type = isNumItem ? "number" : "text";
              inp.disabled = !field.editable;
              inp.value = primValues[idx] === undefined || primValues[idx] === null ? "" : String(primValues[idx]);
              inp.setAttribute("data-usm-focus-key", `${modelId}.${field.name}[${idx}]`);
              inp.addEventListener("input", () => {
                const copy = [...primValues];
                copy[idx] = isNumItem ? Number(inp.value || 0) : inp.value;
                commitPrims(copy);
              });
              rowDiv.appendChild(inp);
            }
            if (field.editable) {
              const delBtn = d.createElement("button");
              delBtn.type = "button";
              delBtn.className = "usm-btn";
              delBtn.textContent = "✕";
              delBtn.addEventListener("click", () => {
                commitPrims(primValues.filter((_, i) => i !== idx));
              });
              rowDiv.appendChild(delBtn);
            }
            wrap.appendChild(rowDiv);
          }
          if (field.editable) {
            const addBtn = d.createElement("button");
            addBtn.type = "button";
            addBtn.className = "usm-btn";
            addBtn.style.alignSelf = "flex-start";
            addBtn.setAttribute("data-composite-add", field.name);
            addBtn.textContent = `+ ${t("common.addItem")}`;
            addBtn.addEventListener("click", () => {
              const nextDefault =
                itemDesc?.enumValues?.[0] ?? (isNumItem ? (itemDesc?.minimum ?? 0) : "");
              commitPrims([...primValues, nextDefault]);
            });
            wrap.appendChild(addBtn);
          }
          return wrap;
        }

        const currentRows: JsonObj[] = Array.isArray(field.value)
          ? (field.value as readonly JsonObj[]).map((r) => ({ ...r }))
          : [];

        const commitRows = (nextRows: JsonObj[]): void => {
          void this.opts.machine.dispatch({
            bindingId: "__PATCH_MODEL__",
            payload: { model: modelId, patch: { [field.name]: nextRows } }
          });
        };

        const tblWrap = d.createElement("div");
        tblWrap.style.overflowX = "auto";
        const tbl = d.createElement("table");
        tbl.className = "usm-subtable";
        const thead = d.createElement("thead");
        const hr = d.createElement("tr");
        for (const sc of subCols) {
          const th = d.createElement("th");
          th.textContent = t(sc.name);
          hr.appendChild(th);
        }
        hr.appendChild(d.createElement("th"));
        thead.appendChild(hr);
        tbl.appendChild(thead);

        const tbody = d.createElement("tbody");
        currentRows.forEach((rowObj, rowIdx) => {
          const tr = d.createElement("tr");
          for (const sc of subCols) {
            const td = d.createElement("td");
            const cellFocusKey = `${modelId}.${field.name}[${rowIdx}].${sc.name}`;
            if (sc.type === "boolean") {
              const cb = d.createElement("input");
              cb.type = "checkbox";
              cb.checked = Boolean(rowObj[sc.name]);
              cb.disabled = !field.editable;
              cb.setAttribute("data-usm-focus-key", cellFocusKey);
              cb.addEventListener("change", () => {
                const copy = currentRows.map((r) => ({ ...r }));
                copy[rowIdx]![sc.name] = cb.checked;
                commitRows(copy);
              });
              td.appendChild(cb);
            } else if (sc.enumValues && sc.enumValues.length > 0) {
              const sel = d.createElement("select");
              sel.className = "usm-select";
              sel.disabled = !field.editable;
              sel.setAttribute("data-usm-focus-key", cellFocusKey);
              if (!sc.required) {
                const emptyOpt = d.createElement("option");
                emptyOpt.value = "";
                emptyOpt.textContent = "—";
                sel.appendChild(emptyOpt);
              }
              for (const ev of sc.enumValues) {
                const opt = d.createElement("option");
                opt.value = String(ev);
                opt.textContent = String(ev);
                if (String(rowObj[sc.name] ?? "") === String(ev)) opt.selected = true;
                sel.appendChild(opt);
              }
              sel.addEventListener("change", () => {
                const copy = currentRows.map((r) => ({ ...r }));
                if (sel.value === "" && !sc.required) {
                  delete copy[rowIdx]![sc.name];
                } else {
                  copy[rowIdx]![sc.name] = sel.value;
                }
                commitRows(copy);
              });
              td.appendChild(sel);
            } else if (sc.type === "array" || sc.type === "object") {
              const inp = d.createElement("input");
              inp.className = "usm-input";
              inp.type = "text";
              inp.disabled = !field.editable;
              inp.value =
                rowObj[sc.name] === undefined || rowObj[sc.name] === null
                  ? ""
                  : JSON.stringify(rowObj[sc.name]);
              inp.setAttribute("data-usm-focus-key", cellFocusKey);
              inp.addEventListener("change", () => {
                const copy = currentRows.map((r) => ({ ...r }));
                if (inp.value.trim() === "") {
                  delete copy[rowIdx]![sc.name];
                } else {
                  try {
                    copy[rowIdx]![sc.name] = JSON.parse(inp.value);
                  } catch {
                    // keep previous structured value if JSON is incomplete
                  }
                }
                commitRows(copy);
              });
              td.appendChild(inp);
            } else {
              const inp = d.createElement("input");
              inp.className = "usm-input";
              const isNum = sc.type === "number" || sc.type === "integer";
              inp.type = isNum ? "number" : "text";
              if (sc.minimum !== undefined) inp.min = String(sc.minimum);
              inp.disabled = !field.editable;
              inp.value =
                rowObj[sc.name] === undefined || rowObj[sc.name] === null
                  ? ""
                  : String(rowObj[sc.name]);
              inp.setAttribute("data-usm-focus-key", cellFocusKey);
              inp.addEventListener("input", () => {
                const copy = currentRows.map((r) => ({ ...r }));
                if (inp.value === "" && !sc.required) {
                  delete copy[rowIdx]![sc.name];
                } else {
                  copy[rowIdx]![sc.name] = isNum ? Number(inp.value || 0) : inp.value;
                }
                commitRows(copy);
              });
              td.appendChild(inp);
            }
            tr.appendChild(td);
          }
          const actTd = d.createElement("td");
          if (field.editable) {
            const delBtn = d.createElement("button");
            delBtn.type = "button";
            delBtn.className = "usm-btn";
            delBtn.textContent = "✕";
            delBtn.addEventListener("click", () => {
              commitRows(currentRows.filter((_, idx) => idx !== rowIdx));
            });
            actTd.appendChild(delBtn);
          }
          tr.appendChild(actTd);
          tbody.appendChild(tr);
        });
        tbl.appendChild(tbody);
        tblWrap.appendChild(tbl);
        wrap.appendChild(tblWrap);

        if (field.editable) {
          const addBtn = d.createElement("button");
          addBtn.type = "button";
          addBtn.className = "usm-btn";
          addBtn.style.alignSelf = "flex-start";
          addBtn.setAttribute("data-composite-add", field.name);
          addBtn.textContent = `+ ${t("common.addItem")}`;
          addBtn.addEventListener("click", () => {
            const blank: JsonObj = {};
            for (const sc of subCols) {
              if (!sc.required && sc.defaultValue === undefined) continue;
              if (sc.defaultValue !== undefined) {
                blank[sc.name] = structuredClone(sc.defaultValue);
              } else if (sc.enumValues && sc.enumValues.length > 0) {
                blank[sc.name] = sc.enumValues[0];
              } else if (sc.type === "boolean") {
                blank[sc.name] = false;
              } else if (sc.type === "integer" || sc.type === "number") {
                blank[sc.name] = sc.minimum ?? 1;
              } else {
                blank[sc.name] = "";
              }
            }
            commitRows([...currentRows, blank]);
          });
          wrap.appendChild(addBtn);
        }
        return wrap;
      },

      ActionBar: (triggers) => {
        const bar = d.createElement("div");
        bar.className = "usm-action-bar";
        for (const btn of triggers) bar.appendChild(btn);
        return bar;
      },

      ActionTrigger: (trigger: ProjectedTriggerNode) => {
        const btn = d.createElement("button");
        btn.type = "button";
        btn.className = `usm-btn usm-btn-${trigger.role}`;
        btn.disabled = !trigger.enabled;
        btn.setAttribute("data-intent", trigger.intent);
        if (trigger.busy) btn.setAttribute("aria-busy", "true");
        btn.textContent = trigger.busy ? `${t(trigger.labelKey)} …` : t(trigger.labelKey);
        btn.addEventListener("click", () => {
          void this.opts.machine.dispatch({ bindingId: trigger.intent }).catch(() => {
            // RFC-7807 errors are recorded automatically in ReactiveSnapshotStore
          });
        });
        return btn;
      },

      FeedbackRegion: (snapshot: FrontendStoreSnapshot) => {
        const div = d.createElement("div");
        div.className = "usm-problem-banner";
        div.setAttribute("role", "alert");
        div.textContent = snapshot.lastProblemCode
          ? `${t("common.error")}: ${snapshot.lastProblemCode}`
          : "";
        return div;
      }
    };
  }

  mount(container: HTMLElement): () => void {
    const render = (): void => {
      const active = this.doc.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
      const focusKey = active?.getAttribute?.("data-usm-focus-key") ?? null;
      const selStart =
        active && typeof active.selectionStart === "number" ? active.selectionStart : null;
      const selEnd =
        active && typeof active.selectionEnd === "number" ? active.selectionEnd : null;

      const registry = this.createRegistry();
      const views = this.opts.projector.renderWithDesignSystem(registry);
      container.replaceChildren(views.root, ...views.overlays);

      if (focusKey) {
        const escapedKey =
          typeof globalThis.CSS !== "undefined" && typeof globalThis.CSS.escape === "function"
            ? globalThis.CSS.escape(focusKey)
            : focusKey;
        const nextFocus = container.querySelector(
          `[data-usm-focus-key="${escapedKey}"]`
        ) as HTMLInputElement | HTMLTextAreaElement | null;
        if (nextFocus) {
          nextFocus.focus({ preventScroll: true });
          if (
            selStart !== null &&
            selEnd !== null &&
            typeof nextFocus.setSelectionRange === "function" &&
            nextFocus.type !== "number" &&
            nextFocus.type !== "checkbox"
          ) {
            try {
              nextFocus.setSelectionRange(selStart, selEnd);
            } catch {
              // ignore selection error on non-text inputs
            }
          }
        }
      }
    };

      render();
      this.renderNow = render;
      this.unsubscribe = this.opts.store.subscribe(render);
      return () => {
        this.renderNow = undefined;
        this.unsubscribe?.();
      };
  }

  private buildLookupCacheKey(port: string, payload: JsonObj): string {
    const keys = Object.keys(payload).sort();
    if (keys.length === 0) return port;
    const normalized: Record<string, unknown> = {};
    for (const k of keys) normalized[k] = payload[k];
    return `${port}::${JSON.stringify(normalized)}`;
  }

  private ensureLookupLoaded(
    sem: CompiledFieldSemantics,
    payload: JsonObj = {},
    forceReload = false
  ): void {
    const port = sem.searchPort;
    if (!port || !this.opts.effects) return;
    const cacheKey = this.buildLookupCacheKey(port, payload);
    if ((!forceReload && this.lookupCache.has(cacheKey)) || this.lookupInFlight.has(cacheKey)) {
      return;
    }
    this.lookupInFlight.add(cacheKey);
    void this.opts.effects
      .emit(port, payload, {
        moduleId: "lookup",
        modelId: "lookup",
        aggregateId: "lookup",
        version: 0,
        principalSubject: "ui",
        timestamp: new Date().toISOString()
      })
      .then((res) => {
        const obj = (res as JsonObj | undefined) ?? {};
        const items = Array.isArray(obj["data"]) ? (obj["data"] as readonly JsonObj[]) : [];
        const valField = sem.valueField ?? "id";
        const dispField = sem.displayField ?? "name";
        const mapped: LookupOption[] = items.map((it) => {
          const v = String(it[valField] ?? "");
          const l = String(it[dispField] ?? it[valField] ?? "");
          if (v) {
            this.resolvedLabels.set(`${port}::${v}`, l);
          }
          return { value: v, label: l };
        });
        this.lookupCache.set(cacheKey, mapped);
        this.lookupInFlight.delete(cacheKey);
        // Trigger re-render with loaded lookup labels
        this.opts.store.setPortPending(`__lookup_done_${cacheKey}`, false);
      })
      .catch(() => {
        this.lookupInFlight.delete(cacheKey);
      });
  }

  private renderStructuredObjectEditor(
    legendTitle: string,
    rawVal: unknown,
    subFields: Readonly<Record<string, CompiledFieldDescriptor>> | undefined,
    additionalProps: CompiledFieldDescriptor | undefined,
    editable: boolean,
    focusPrefix: string,
    onPatch: (nextObj: JsonObj) => void
  ): HTMLElement {
    const d = this.doc;
    const t = (k: string): string => humanizeKey(k, this.activeMessages);
    const fs = d.createElement("fieldset");
    fs.className = "usm-fieldset";
    const legend = d.createElement("legend");
    legend.textContent = legendTitle;
    fs.appendChild(legend);

    const curObj: JsonObj =
      rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)
        ? { ...(rawVal as JsonObj) }
        : {};

    for (const sub of Object.values(subFields ?? {})) {
      if (sub.readOnly) continue;
      const subKey = sub.name;
      const subFocus = `${focusPrefix}.${subKey}`;
      const subVal = curObj[subKey];

      const setSub = (nextSubVal: unknown): void => {
        const next: JsonObj = { ...curObj };
        if (nextSubVal === undefined) {
          delete next[subKey];
        } else {
          next[subKey] = nextSubVal;
        }
        onPatch(next);
      };

      if (
        sub.type === "object" &&
        ((sub.properties && Object.keys(sub.properties).length > 0) || sub.additionalProperties)
      ) {
        fs.appendChild(
          this.renderStructuredObjectEditor(
            t(subKey),
            subVal,
            sub.properties,
            sub.additionalProperties,
            editable,
            subFocus,
            setSub
          )
        );
      } else if (sub.type === "array" && sub.items?.properties) {
        const listWrap = d.createElement("div");
        listWrap.className = "usm-field";
        const listLbl = d.createElement("div");
        listLbl.className = "usm-label";
        listLbl.textContent = t(subKey);
        listWrap.appendChild(listLbl);

        const cols = Object.values(sub.items.properties);
        const rows: JsonObj[] = Array.isArray(subVal)
          ? (subVal as readonly JsonObj[]).map((r) => ({ ...r }))
          : [];
        const tbl = d.createElement("table");
        tbl.className = "usm-subtable";
        const thead = d.createElement("thead");
        const hr = d.createElement("tr");
        for (const c of cols) {
          const th = d.createElement("th");
          th.textContent = t(c.name);
          hr.appendChild(th);
        }
        hr.appendChild(d.createElement("th"));
        thead.appendChild(hr);
        tbl.appendChild(thead);
        const tbody = d.createElement("tbody");
        rows.forEach((rObj, rIdx) => {
          const tr = d.createElement("tr");
          for (const c of cols) {
            const td = d.createElement("td");
            const inp = d.createElement("input");
            inp.className = "usm-input";
            const isNum = c.type === "number" || c.type === "integer";
            inp.type = isNum ? "number" : "text";
            inp.disabled = !editable;
            inp.value = rObj[c.name] === undefined || rObj[c.name] === null ? "" : String(rObj[c.name]);
            inp.setAttribute("data-usm-focus-key", `${subFocus}[${rIdx}].${c.name}`);
            inp.addEventListener("input", () => {
              const copy = rows.map((r) => ({ ...r }));
              copy[rIdx]![c.name] = isNum ? Number(inp.value || 0) : inp.value;
              setSub(copy);
            });
            td.appendChild(inp);
            tr.appendChild(td);
          }
          const actTd = d.createElement("td");
          if (editable) {
            const delBtn = d.createElement("button");
            delBtn.type = "button";
            delBtn.className = "usm-btn";
            delBtn.textContent = "✕";
            delBtn.addEventListener("click", () => {
              setSub(rows.filter((_, idx) => idx !== rIdx));
            });
            actTd.appendChild(delBtn);
          }
          tr.appendChild(actTd);
          tbody.appendChild(tr);
        });
        tbl.appendChild(tbody);
        listWrap.appendChild(tbl);
        if (editable) {
          const addBtn = d.createElement("button");
          addBtn.type = "button";
          addBtn.className = "usm-btn";
          addBtn.style.alignSelf = "flex-start";
          addBtn.textContent = `+ ${t("common.addItem")}`;
          addBtn.addEventListener("click", () => {
            const blank: JsonObj = {};
            for (const c of cols) {
              if (c.required) {
                blank[c.name] = c.type === "number" || c.type === "integer" ? 0 : "";
              }
            }
            setSub([...rows, blank]);
          });
          listWrap.appendChild(addBtn);
        }
        fs.appendChild(listWrap);
      } else if (sub.type === "boolean") {
        const row = d.createElement("div");
        row.className = "usm-field usm-field-checkbox";
        const cb = d.createElement("input");
        cb.type = "checkbox";
        cb.checked = Boolean(subVal);
        cb.disabled = !editable;
        cb.setAttribute("data-usm-focus-key", subFocus);
        cb.addEventListener("change", () => setSub(cb.checked));
        const lbl = d.createElement("label");
        lbl.className = "usm-label";
        lbl.textContent = t(subKey);
        row.appendChild(cb);
        row.appendChild(lbl);
        fs.appendChild(row);
      } else if (sub.enumValues && sub.enumValues.length > 0) {
        const row = d.createElement("div");
        row.className = "usm-field";
        const lbl = d.createElement("label");
        lbl.className = "usm-label";
        lbl.textContent = t(subKey);
        const sel = d.createElement("select");
        sel.className = "usm-select";
        sel.disabled = !editable;
        sel.setAttribute("data-usm-focus-key", subFocus);
        const ph = d.createElement("option");
        ph.value = "";
        ph.textContent = `— ${t("common.pleaseSelect")} —`;
        sel.appendChild(ph);
        for (const ev of sub.enumValues) {
          const opt = d.createElement("option");
          opt.value = String(ev);
          opt.textContent = String(ev);
          if (String(subVal ?? "") === String(ev)) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener("change", () => setSub(sel.value === "" ? undefined : sel.value));
        row.appendChild(lbl);
        row.appendChild(sel);
        fs.appendChild(row);
      } else {
        const row = d.createElement("div");
        row.className = "usm-field";
        const lbl = d.createElement("label");
        lbl.className = "usm-label";
        lbl.textContent = t(subKey);
        const inp = d.createElement("input");
        inp.className = "usm-input";
        const isNum = sub.type === "number" || sub.type === "integer";
        inp.type = isNum ? "number" : "text";
        inp.disabled = !editable;
        inp.value = subVal === undefined || subVal === null ? "" : String(subVal);
        inp.setAttribute("data-usm-focus-key", subFocus);
        inp.addEventListener("input", () => {
          setSub(inp.value === "" ? undefined : isNum ? Number(inp.value) : inp.value);
        });
        row.appendChild(lbl);
        row.appendChild(inp);
        fs.appendChild(row);
      }
    }

    if (additionalProps) {
      const staticKeys = new Set(Object.keys(subFields ?? {}));
      const isNumVal = additionalProps.type === "number" || additionalProps.type === "integer";
      const dynEntries = Object.entries(curObj).filter(([k]) => !staticKeys.has(k));

      for (const [dynKey, dynVal] of dynEntries) {
        const kvRow = d.createElement("div");
        kvRow.className = "usm-kv-row";
        const keyLabel = d.createElement("span");
        keyLabel.className = "usm-label";
        keyLabel.textContent = t(dynKey);
        const valInp = d.createElement("input");
        valInp.className = "usm-input";
        valInp.type = isNumVal ? "number" : "text";
        valInp.disabled = !editable;
        valInp.value = dynVal === undefined || dynVal === null ? "" : String(dynVal);
        valInp.setAttribute("data-usm-focus-key", `${focusPrefix}.${dynKey}`);
        valInp.addEventListener("input", () => {
          const next: JsonObj = { ...curObj };
          next[dynKey] = isNumVal ? Number(valInp.value || 0) : valInp.value;
          onPatch(next);
        });
        kvRow.appendChild(keyLabel);
        kvRow.appendChild(valInp);
        if (editable) {
          const rmBtn = d.createElement("button");
          rmBtn.type = "button";
          rmBtn.className = "usm-btn";
          rmBtn.textContent = "✕";
          rmBtn.addEventListener("click", () => {
            const next: JsonObj = { ...curObj };
            delete next[dynKey];
            onPatch(next);
          });
          kvRow.appendChild(rmBtn);
        }
        fs.appendChild(kvRow);
      }

      if (editable) {
        const addRow = d.createElement("div");
        addRow.className = "usm-kv-row";
        const newKeyInp = d.createElement("input");
        newKeyInp.className = "usm-input";
        newKeyInp.placeholder = t("common.keyPlaceholder");
        newKeyInp.setAttribute("data-usm-focus-key", `${focusPrefix}.__newKey`);
        const newValInp = d.createElement("input");
        newValInp.className = "usm-input";
        newValInp.type = isNumVal ? "number" : "text";
        newValInp.placeholder = isNumVal ? "0" : t("common.valuePlaceholder");
        newValInp.setAttribute("data-usm-focus-key", `${focusPrefix}.__newVal`);
        const addKvBtn = d.createElement("button");
        addKvBtn.type = "button";
        addKvBtn.className = "usm-btn";
        addKvBtn.setAttribute("data-kv-add", focusPrefix);
        addKvBtn.textContent = "+";
        addKvBtn.addEventListener("click", () => {
          const k = newKeyInp.value.trim();
          if (!k) return;
          const next: JsonObj = {
            ...curObj,
            [k]: isNumVal ? Number(newValInp.value || 0) : newValInp.value
          };
          onPatch(next);
        });
        addRow.appendChild(newKeyInp);
        addRow.appendChild(newValInp);
        addRow.appendChild(addKvBtn);
        fs.appendChild(addRow);
      }
    }

    return fs;
  }

  private formatDisplayValue(
    fieldName: string,
    val: unknown,
    rowContext: JsonObj,
    sem?: CompiledFieldSemantics,
    expandComplex = false,
    depth = 0
  ): Node {
    const d = this.doc;
    const t = (k: string): string => humanizeKey(k, this.activeMessages);
    if (val === undefined || val === null || val === "") {
      return d.createTextNode("—");
    }
    if (sem?.kind === "document" && val && typeof val === "object" && !Array.isArray(val)) {
      const docObj = val as JsonObj;
      return d.createTextNode(
        `${String(docObj["filename"] ?? docObj["blobId"] ?? "Dokument")} [${String(docObj["scanStatus"] ?? "CLEAN")}]`
      );
    }
    if (sem?.kind === "documentList" && Array.isArray(val)) {
      return d.createTextNode(`${val.length} ${t("common.docsShort")}`);
    }
    if ((sem?.kind === "lookup" || sem?.kind === "autocomplete") && sem.searchPort) {
      const remembered = this.resolvedLabels.get(`${sem.searchPort}::${String(val)}`);
      if (remembered) {
        return d.createTextNode(remembered);
      }
      if (sem.kind === "lookup" && !sem.dependsOn && !sem.searchParam) {
        this.ensureLookupLoaded(sem, sem.limit ? { pageSize: sem.limit } : {});
      }
      const hit = this.lookupCache
        .get(sem.searchPort)
        ?.find((o) => o.value === String(val));
      return d.createTextNode(hit ? hit.label : String(val));
    }
    if (sem?.kind === "money") {
      const currency = sem.currencyField
        ? String(rowContext[sem.currencyField] ?? "CHF")
        : "CHF";
      const formatted = Number(val).toLocaleString("de-CH", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });
      return d.createTextNode(`${currency} ${formatted}`);
    }
    if (fieldName === "status" && typeof val === "string") {
      const badge = d.createElement("span");
      badge.className = `usm-badge usm-badge-${val}`;
      badge.textContent = val;
      return badge;
    }
    if (Array.isArray(val)) {
      if (val.length === 0) return d.createTextNode("— (0)");
      if (!expandComplex || depth >= 2) {
        if (val.every((it) => it === null || typeof it !== "object")) {
          return d.createTextNode(val.map((it) => String(it ?? "")).join(", "));
        }
        return d.createTextNode(`${val.length} ${t("common.itemsShort")}`);
      }
      if (val.every((it) => it === null || typeof it !== "object")) {
        return d.createTextNode(val.map((it) => String(it ?? "")).join(", "));
      }
      const objItems = val.filter((it): it is JsonObj => Boolean(it && typeof it === "object" && !Array.isArray(it)));
      const colSet = new Set<string>();
      for (const item of objItems) {
        for (const k of Object.keys(item)) {
          if (!k.startsWith("_") && colSet.size < 8) colSet.add(k);
        }
      }
      const cols = [...colSet];
      const tblWrap = d.createElement("div");
      tblWrap.style.overflowX = "auto";
      const tbl = d.createElement("table");
      tbl.className = "usm-subtable";
      const thead = d.createElement("thead");
      const hr = d.createElement("tr");
      for (const c of cols) {
        const th = d.createElement("th");
        th.textContent = t(c);
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      tbl.appendChild(thead);
      const tbody = d.createElement("tbody");
      for (const item of objItems) {
        const tr = d.createElement("tr");
        for (const c of cols) {
          const td = d.createElement("td");
          td.appendChild(this.formatDisplayValue(c, item[c], item, undefined, false, depth + 1));
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      tblWrap.appendChild(tbl);
      return tblWrap;
    }
    if (val && typeof val === "object") {
      const entries = Object.entries(val as JsonObj).filter(
        ([k, v]) => !k.startsWith("_") && v !== undefined
      );
      if (entries.length === 0) return d.createTextNode("—");
      if (!expandComplex || depth >= 2) {
        const compact = entries
          .slice(0, 4)
          .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
          .join(" · ");
        return d.createTextNode(entries.length > 4 ? `${compact} …` : compact);
      }
      const dl = d.createElement("dl");
      dl.className = "usm-mini-dl";
      for (const [k, v] of entries) {
        const dt = d.createElement("dt");
        dt.textContent = t(k);
        const dd = d.createElement("dd");
        dd.appendChild(this.formatDisplayValue(k, v, val as JsonObj, undefined, true, depth + 1));
        dl.appendChild(dt);
        dl.appendChild(dd);
      }
      return dl;
    }
    if (typeof val === "boolean") {
      return d.createTextNode(t(val ? "common.yes" : "common.no"));
    }
    if (typeof val === "number") {
      return d.createTextNode(
        Number.isInteger(val)
          ? val.toLocaleString("de-CH")
          : val.toLocaleString("de-CH", { maximumFractionDigits: 2 })
      );
    }
    return d.createTextNode(String(val));
  }
}
