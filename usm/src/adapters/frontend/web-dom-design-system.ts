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
  ProjectedKpiNode,
  ProjectedShellPlan,
  ProjectedSurfaceNode,
  ProjectedTabNode,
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
  readonly shellHeaderControls?: HTMLElement;
}

export interface LookupOption {
  readonly value: string;
  readonly label: string;
}

export const USM_WEB_DESIGN_SYSTEM_CSS = `
:root {
  --usm-bg: #f4f6f9;
  --usm-surface: #ffffff;
  --usm-muted-bg: #f1f5f9;
  --usm-border: #d8dee9;
  --usm-text: #182230;
  --usm-muted: #526071;
  --usm-primary: #0f52ba;
  --usm-primary-fg: #ffffff;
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
.usm-theme-stone {
  --usm-bg: #ffffff;
  --usm-surface: #ffffff;
  --usm-muted-bg: #f5f5f4;
  --usm-border: #e7e5e4;
  --usm-text: #1c1917;
  --usm-muted: #78716c;
  --usm-primary: #1c1917;
  --usm-primary-fg: #fafaf9;
  --usm-primary-hover: #292524;
  --usm-danger: #dc2626;
  --usm-danger-hover: #b91c1c;
  --usm-success-bg: #d1fae5;
  --usm-success-fg: #065f46;
  --usm-warn-bg: #fef3c7;
  --usm-warn-fg: #92400e;
  --usm-err-bg: #fee2e2;
  --usm-err-fg: #991b1b;
  --usm-radius: 10px;
}
html { scrollbar-gutter: stable; }
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  background: var(--usm-bg);
  color: var(--usm-text);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.usm-app-root {
  min-height: 100vh;
  background: var(--usm-bg);
  color: var(--usm-text);
}
.usm-shell-top-strip {
  padding: 6px 24px;
  font-size: 0.85rem;
  text-align: center;
}
.usm-shell-top-strip.tone-amber { background: #fbbf24; color: #451a03; }
.usm-shell-top-strip.tone-violet { background: #ddd6fe; color: #2e1065; }
.usm-shell-top-strip.tone-sky { background: #bae6fd; color: #082f49; }
.usm-shell-header {
  background: var(--usm-primary);
  color: var(--usm-primary-fg);
}
.usm-shell-header-inner {
  max-width: 1536px;
  margin: 0 auto;
  padding: 10px 18px;
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px 12px;
}
@media (max-width: 1080px) {
  .usm-shell-header-inner { flex-wrap: wrap; }
}
.usm-shell-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-shrink: 0;
  white-space: nowrap;
}
.usm-shell-logo {
  width: 30px;
  height: 30px;
  border-radius: 6px;
  background: var(--usm-primary-fg);
  color: var(--usm-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 0.95rem;
  flex-shrink: 0;
}
.usm-shell-brand-title {
  display: block;
  font-weight: 700;
  font-size: 0.92rem;
  line-height: 1.2;
}
.usm-shell-brand-sub {
  display: block;
  font-size: 0.71rem;
  opacity: 0.8;
  line-height: 1.25;
}
.usm-shell-nav {
  display: flex;
  flex-wrap: nowrap;
  gap: 1px;
  align-items: center;
}
.usm-shell-nav-btn {
  appearance: none;
  background: transparent;
  color: var(--usm-primary-fg);
  border: none;
  border-radius: 6px;
  padding: 5px 7px;
  font-size: 0.81rem;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  transition: background 0.12s;
}
.usm-shell-nav-btn:hover:not(:disabled) { background: rgba(250, 250, 249, 0.1); }
.usm-shell-nav-btn.active { background: rgba(250, 250, 249, 0.16); font-weight: 600; }
.usm-shell-nav-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.usm-shell-nav-badge {
  background: #bae6fd;
  color: #082f49;
  border-radius: 999px;
  padding: 1px 7px;
  font-size: 0.72rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.usm-shell-controls-slot {
  margin-left: auto;
  display: flex;
  flex-wrap: nowrap;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
}
.usm-shell-subbanner {
  border-bottom: 1px solid var(--usm-border);
  font-size: 0.85rem;
}
.usm-shell-subbanner-inner {
  max-width: 1536px;
  margin: 0 auto;
  padding: 8px 24px;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px 16px;
}
.usm-shell-subbanner.tone-amber-subtle, .usm-shell-subbanner.tone-amber {
  background: #fffbeb;
  border-bottom-color: #fde68a;
  color: #451a03;
}
.usm-shell-subbanner.tone-violet {
  background: #ede9fe;
  border-bottom-color: #c4b5fd;
  color: #2e1065;
}
.usm-shell-subbanner.tone-sky {
  background: #f0f9ff;
  border-bottom-color: #bae6fd;
  color: #0c4a6e;
}
.usm-shell-subbanner.tone-muted {
  background: var(--usm-muted-bg);
  color: var(--usm-text);
}
.usm-workspace {
  max-width: 1536px;
  margin: 0 auto;
  padding: 24px 24px 56px;
  display: flex;
  flex-direction: column;
  gap: 20px;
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
  font-weight: 600;
}
.usm-workspace-body {
  display: grid;
  grid-template-columns: 1fr;
  gap: 20px;
  align-items: start;
}
.usm-workspace-body.has-detail {
  grid-template-columns: minmax(0, 1.35fr) minmax(340px, 1fr);
}
.usm-stack {
  display: flex;
  flex-direction: column;
  gap: 20px;
  min-width: 0;
}
.usm-page-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px 16px;
  margin-bottom: 4px;
}
.usm-page-heading {
  margin: 0;
  font-size: 1.5rem;
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.25;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.usm-page-subtitle {
  margin: 4px 0 0;
  font-size: 0.875rem;
  color: var(--usm-muted);
  min-height: 1.25rem;
}
.usm-card {
  background: var(--usm-surface);
  border: 1px solid var(--usm-border);
  border-radius: var(--usm-radius);
  padding: 20px 22px;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.03);
  min-width: 0;
}
.usm-section-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  margin-bottom: 12px;
}
.usm-section-title {
  margin: 0;
  font-size: 1.02rem;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.usm-section-desc {
  margin: 0 0 14px;
  font-size: 0.875rem;
  color: var(--usm-muted);
  line-height: 1.5;
}
.usm-tabs-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 8px 16px;
  border-bottom: 1px solid var(--usm-border);
  margin-bottom: 18px;
}
.usm-tabs-list {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  margin-bottom: -1px;
}
.usm-tab-btn {
  appearance: none;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  padding: 8px 14px 10px;
  font-size: 0.875rem;
  font-weight: 500;
  font-family: inherit;
  color: var(--usm-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: color 0.12s, border-color 0.12s;
}
.usm-tab-btn:hover { color: var(--usm-text); }
.usm-tab-btn.active {
  color: var(--usm-text);
  font-weight: 600;
  border-bottom-color: var(--usm-primary);
}
.usm-tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #f59e0b;
  display: inline-block;
}
.usm-tab-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-bottom: 8px;
}
.usm-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 16px;
}
.usm-kpi-card {
  background: var(--usm-surface);
  border: 1px solid var(--usm-border);
  border-radius: var(--usm-radius);
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 4px;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.03);
}
.usm-kpi-label {
  font-size: 0.74rem;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--usm-muted);
}
.usm-kpi-value {
  font-size: 1.5rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
}
.usm-kpi-value.tone-good { color: #047857; }
.usm-kpi-value.tone-warn { color: #b45309; }
.usm-kpi-value.tone-error { color: #b91c1c; }
.usm-kpi-note {
  font-size: 0.76rem;
  color: var(--usm-muted);
  align-self: stretch;
}
.usm-bar {
  position: relative;
  height: 8px;
  width: 100%;
  background: var(--usm-muted-bg);
  border-radius: 999px;
  overflow: hidden;
  margin-top: 4px;
}
.usm-bar-fill {
  height: 100%;
  border-radius: 999px;
}
.usm-bar-fill.tone-good { background: #10b981; }
.usm-bar-fill.tone-warn { background: #f59e0b; }
.usm-bar-fill.tone-error { background: #ef4444; }
.usm-bar-tick {
  position: absolute;
  top: 0;
  height: 100%;
  width: 1px;
  background: rgba(28, 25, 23, 0.35);
}
.usm-bar-tick.full {
  background: rgba(28, 25, 23, 0.7);
}
.usm-segments-bar {
  display: flex;
  height: 8px;
  width: 100%;
  border-radius: 999px;
  overflow: hidden;
  background: var(--usm-muted-bg);
  margin-top: 4px;
}
.usm-seg-approved { background: #10b981; }
.usm-seg-submitted { background: #38bdf8; }
.usm-seg-returned { background: #fbbf24; }
.usm-seg-draft { background: #a8a29e; }
.usm-seg-missing { background: #e7e5e4; }
.usm-callout-banner {
  border-radius: 8px;
  border: 1px solid var(--usm-border);
  padding: 11px 16px;
  font-size: 0.875rem;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}
.usm-callout-banner.tone-amber { background: #fffbeb; border-color: #fcd34d; color: #451a03; }
.usm-callout-banner.tone-sky { background: #f0f9ff; border-color: #bae6fd; color: #0c4a6e; }
.usm-callout-banner.tone-red { background: #fef2f2; border-color: #fecaca; color: #7f1d1d; }
.usm-callout-banner.tone-emerald { background: #ecfdf5; border-color: #a7f3d0; color: #064e3b; }
.usm-callout-banner.tone-violet { background: #f5f3ff; border-color: #ddd6fe; color: #2e1065; }
.usm-callout-banner.tone-muted { background: var(--usm-muted-bg); border-color: var(--usm-border); color: var(--usm-text); }
.usm-action-bar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.usm-btn {
  appearance: none;
  border-radius: 6px;
  height: 34px;
  padding: 0 13px;
  font-size: 0.86rem;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  border: 1px solid var(--usm-border);
  background: var(--usm-surface);
  color: var(--usm-text);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
  transition: background 0.12s, opacity 0.12s, border-color 0.12s;
}
.usm-btn:hover:not(:disabled) { background: var(--usm-muted-bg); }
.usm-btn-primary {
  background: var(--usm-primary);
  border-color: var(--usm-primary);
  color: var(--usm-primary-fg);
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
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
  margin-bottom: 14px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--usm-border);
}
.usm-table-wrap {
  width: 100%;
  overflow-x: auto;
}
.usm-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.875rem;
}
.usm-table th {
  text-align: left;
  font-size: 0.76rem;
  font-weight: 600;
  color: var(--usm-muted);
  padding: 10px 12px;
  border-bottom: 1px solid var(--usm-border);
  white-space: nowrap;
}
.usm-table th.num, .usm-table td.num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.usm-table th.center, .usm-table td.center {
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.usm-table td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--usm-border);
  vertical-align: middle;
}
.usm-table tbody tr:last-child td { border-bottom: none; }
.usm-table tbody tr.clickable { cursor: pointer; }
.usm-table tbody tr.clickable:hover { background: var(--usm-muted-bg); }
.usm-table tr.group-row td {
  background: var(--usm-muted-bg);
  font-weight: 600;
  font-size: 0.82rem;
}
.usm-table tr.total-row td {
  font-weight: 600;
  border-top: 2px solid var(--usm-border);
  background: var(--usm-muted-bg);
}
.usm-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 500;
  white-space: nowrap;
  background: var(--usm-muted-bg);
  color: var(--usm-text);
}
.usm-badge-draft, .usm-badge-missing { background: #e7e5e4; color: #292524; }
.usm-badge-submitted, .usm-badge-SUBMITTED, .usm-badge-open, .usm-badge-standard { background: #e0f2fe; color: #075985; }
.usm-badge-returned, .usm-badge-pending_approval, .usm-badge-revert_pending { background: #fef3c7; color: #92400e; }
.usm-badge-approved, .usm-badge-APPROVED, .usm-badge-ACTIVE, .usm-badge-handed_in, .usm-badge-in_force { background: #d1fae5; color: #065f46; }
.usm-badge-rejected, .usm-badge-REJECTED, .usm-badge-reverted { background: #fee2e2; color: #991b1b; }
.usm-badge-practice { background: #ede9fe; color: #5b21b6; }
.usm-finding-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.usm-finding-card {
  border: 1px solid var(--usm-border);
  border-left-width: 4px;
  border-radius: 6px;
  padding: 10px 14px;
  background: var(--usm-surface);
}
.usm-finding-card.sev-error { border-left-color: #ef4444; }
.usm-finding-card.sev-warning { border-left-color: #f59e0b; }
.usm-finding-card.sev-info { border-left-color: #0ea5e9; }
.usm-finding-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.usm-sev-pill {
  border-radius: 4px;
  padding: 1px 6px;
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
}
.usm-sev-pill.sev-error { background: #fee2e2; color: #991b1b; }
.usm-sev-pill.sev-warning { background: #fef3c7; color: #92400e; }
.usm-sev-pill.sev-info { background: #e0f2fe; color: #075985; }
.usm-matrix-dot {
  width: 18px;
  height: 18px;
  border-radius: 999px;
  display: inline-block;
  vertical-align: middle;
  border: none;
}
.usm-matrix-dot.done { background: #10b981; }
.usm-matrix-dot.open { background: #f59e0b; }
.usm-ring {
  width: 56px;
  height: 56px;
  border-radius: 999px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.usm-ring-inner {
  width: 42px;
  height: 42px;
  border-radius: 999px;
  background: var(--usm-surface);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 0.78rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.usm-thread {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.usm-thread-msg {
  border: 1px solid var(--usm-border);
  border-radius: 8px;
  padding: 10px 14px;
  font-size: 0.875rem;
}
.usm-thread-msg.history {
  background: #fffbeb;
  border-color: #fde68a;
}
.usm-dl {
  display: grid;
  grid-template-columns: minmax(150px, 210px) 1fr;
  gap: 10px 16px;
  margin: 0 0 14px;
}
.usm-dl:last-child { margin-bottom: 0; }
.usm-dl dt {
  color: var(--usm-muted);
  font-size: 0.84rem;
  font-weight: 500;
}
.usm-dl dd {
  margin: 0;
  font-size: 0.9rem;
  font-weight: 500;
  word-break: break-word;
}
.usm-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.usm-form-grid {
  display: grid;
  gap: 12px 16px;
}
.usm-form-grid.cols-2 { grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
.usm-form-grid.cols-4 { grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); }
.usm-form-inline {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
}
.usm-form-inline .usm-field { min-width: 150px; flex: 1 1 150px; }
.usm-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.usm-field-checkbox {
  flex-direction: row;
  align-items: center;
  gap: 9px;
}
.usm-label {
  font-size: 0.8rem;
  font-weight: 500;
  color: var(--usm-text);
}
.usm-req { color: var(--usm-danger); margin-left: 3px; }
.usm-input, .usm-select, .usm-textarea {
  width: 100%;
  height: 36px;
  padding: 6px 11px;
  border: 1px solid var(--usm-border);
  border-radius: 6px;
  font-size: 0.875rem;
  font-family: inherit;
  color: var(--usm-text);
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.02);
}
.usm-textarea { height: auto; padding: 8px 11px; }
.usm-input[aria-invalid="true"], .usm-textarea[aria-invalid="true"], .usm-select[aria-invalid="true"] {
  border-color: var(--usm-danger);
  background: #fffbfa;
}
.usm-field-error {
  color: var(--usm-err-fg);
  font-size: 0.78rem;
  font-weight: 500;
}
.usm-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  z-index: 100;
}
.usm-dialog {
  background: var(--usm-surface);
  border: 1px solid var(--usm-border);
  border-radius: var(--usm-radius);
  width: min(920px, 100%);
  max-height: 90vh;
  overflow-y: auto;
  padding: 22px 24px;
  box-shadow: 0 20px 40px rgba(15, 23, 42, 0.2);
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
  background: var(--usm-muted-bg);
}
.usm-fieldset > legend {
  font-size: 0.84rem;
  font-weight: 600;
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
  font-weight: 500;
}
.usm-mini-dl dd { margin: 0; }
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
  background: var(--usm-muted-bg);
  color: var(--usm-muted);
}
.usm-step-pill.active {
  background: var(--usm-primary);
  color: var(--usm-primary-fg);
}
.usm-subtable {
  width: 100%;
  border-collapse: collapse;
  margin-top: 4px;
}
.usm-subtable th, .usm-subtable td {
  padding: 7px 9px;
  border-bottom: 1px solid var(--usm-border);
  font-size: 0.84rem;
}
.usm-toast-bar {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 60;
  max-width: 420px;
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.usm-toast {
  padding: 10px 15px;
  border-radius: 8px;
  font-size: 0.86rem;
  font-weight: 500;
  background: var(--usm-success-bg);
  color: var(--usm-success-fg);
  border: 1px solid rgba(6, 95, 70, 0.2);
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.12);
}
.usm-problem-banner {
  padding: 10px 14px;
  border-radius: 8px;
  background: var(--usm-err-bg);
  color: var(--usm-err-fg);
  border: 1px solid rgba(185, 28, 28, 0.25);
  font-size: 0.875rem;
  font-weight: 500;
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
  background: var(--usm-muted-bg);
  font-size: 0.85rem;
}
.usm-section-body > .usm-card {
  border: none;
  padding: 0;
  box-shadow: none;
  background: transparent;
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
  "common.download": "Herunterladen",
  "common.keyPlaceholder": "Schlüssel…",
  "common.valuePlaceholder": "Wert…",
  "common.whatToDo": "Was tun:",
  "common.showAll": "alle anzeigen",
  "common.showLess": "weniger anzeigen",
  "common.noFindings": "Keine offenen Befunde.",
  "common.done": "erledigt",
  "common.open": "offen",
  "common.stepsDone": "Schritte erledigt",
  "status.draft": "Entwurf",
  "status.missing": "Offen",
  "status.submitted": "Eingereicht",
  "status.returned": "Rückfrage",
  "status.approved": "Freigegeben",
  "status.open": "Offen",
  "status.handed_in": "Abgegeben",
  "status.in_force": "In Kraft",
  "status.pending_approval": "4-Augen ausstehend",
  "status.revert_pending": "Rücknahme ausstehend",
  "status.rejected": "Abgelehnt",
  "status.reverted": "Zurückgenommen",
  "status.standard": "Produktiv",
  "status.practice": "Übungsumgebung",
  "severity.error": "Fehler",
  "severity.warning": "Warnung",
  "severity.info": "Hinweis"
};

const BLOCK_WIDGETS = new Set([
  "finding-list",
  "checklist-matrix",
  "step-path",
  "data-table",
  "settlement-table",
  "klr-matrix",
  "conversation-thread"
]);

function formatChfNumber(val: number, decimals = 0): string {
  const fixed =
    decimals > 0
      ? val.toFixed(decimals)
      : Number.isInteger(val)
        ? String(val)
        : val.toFixed(2).replace(/\.00$/, "");
  const [intPartRaw, fracPart] = fixed.split(".");
  const sign = intPartRaw!.startsWith("-") ? "−" : "";
  const digits = intPartRaw!.replace(/^-/, "");
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, "’");
  return fracPart ? `${sign}${grouped}.${fracPart}` : `${sign}${grouped}`;
}

function formatDateCh(isoStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoStr.trim());
  if (!m) return isoStr;
  return `${m[3]}.${m[2]}.${m[1]}`;
}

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
  private readonly activeTabs = new Map<string, string>();
  private readonly expandedFindingGroups = new Set<string>();
  private readonly openBannerDetails = new Map<string, boolean>();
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
      Shell: (shell: ProjectedShellPlan) => {
        const wrap = d.createElement("div");
        wrap.className = "usm-shell";

        if (shell.topBanner) {
          const strip = d.createElement("div");
          strip.className = `usm-shell-top-strip tone-${shell.topBanner.tone}`;
          strip.setAttribute("role", "note");
          if (shell.topBanner.strongKey) {
            const strong = d.createElement("strong");
            strong.textContent = t(shell.topBanner.strongKey);
            strip.appendChild(strong);
            strip.appendChild(d.createTextNode(" – "));
          }
          strip.appendChild(d.createTextNode(t(shell.topBanner.textKey)));
          wrap.appendChild(strip);
        }

        const header = d.createElement("header");
        header.className = "usm-shell-header";
        const inner = d.createElement("div");
        inner.className = "usm-shell-header-inner";

        const brand = d.createElement("div");
        brand.className = "usm-shell-brand";
        if (shell.brandIcon) {
          const logo = d.createElement("span");
          logo.className = "usm-shell-logo";
          logo.setAttribute("aria-hidden", "true");
          logo.textContent = shell.brandIcon;
          brand.appendChild(logo);
        }
        const brandTxt = d.createElement("div");
        const titleEl = d.createElement("strong");
        titleEl.className = "usm-shell-brand-title";
        titleEl.textContent = t(shell.titleKey);
        brandTxt.appendChild(titleEl);
        if (shell.subtitleKey) {
          const subEl = d.createElement("span");
          subEl.className = "usm-shell-brand-sub";
          subEl.textContent = t(shell.subtitleKey);
          brandTxt.appendChild(subEl);
        }
        brand.appendChild(brandTxt);
        inner.appendChild(brand);

        if (shell.nav.length > 0) {
          const navEl = d.createElement("nav");
          navEl.className = "usm-shell-nav";
          navEl.setAttribute("aria-label", "Hauptnavigation");
          for (const item of shell.nav) {
            const btn = d.createElement("button");
            btn.type = "button";
            btn.className = item.active ? "usm-shell-nav-btn active" : "usm-shell-nav-btn";
            btn.disabled = !item.trigger.enabled;
            btn.setAttribute("data-intent", item.trigger.intent);
            if (item.active) btn.setAttribute("aria-current", "page");
            btn.appendChild(d.createTextNode(t(item.trigger.labelKey)));
            if (item.badgeCount && item.badgeCount > 0) {
              const b = d.createElement("span");
              b.className = "usm-shell-nav-badge";
              b.textContent = String(item.badgeCount);
              btn.appendChild(b);
            }
            btn.addEventListener("click", () => {
              void this.opts.machine.dispatch({ bindingId: item.trigger.intent }).catch(() => {});
            });
            navEl.appendChild(btn);
          }
          inner.appendChild(navEl);
        }

        if (this.opts.shellHeaderControls) {
          const slot = d.createElement("div");
          slot.className = "usm-shell-controls-slot";
          slot.appendChild(this.opts.shellHeaderControls);
          inner.appendChild(slot);
        }

        header.appendChild(inner);
        wrap.appendChild(header);

        for (const b of shell.banners) {
          const sub = d.createElement("div");
          sub.className = `usm-shell-subbanner tone-${b.tone}`;
          const subInner = d.createElement("div");
          subInner.className = "usm-shell-subbanner-inner";

          if (b.collapsible && b.summaryKey) {
            const isOpen = this.openBannerDetails.get(b.id) ?? Boolean(b.defaultOpen);
            const detailsBox = d.createElement("div");
            detailsBox.style.flex = "1 1 320px";
            const summaryBtn = d.createElement("button");
            summaryBtn.type = "button";
            summaryBtn.style.background = "transparent";
            summaryBtn.style.border = "none";
            summaryBtn.style.padding = "0";
            summaryBtn.style.font = "inherit";
            summaryBtn.style.fontWeight = "600";
            summaryBtn.style.color = "inherit";
            summaryBtn.style.cursor = "pointer";
            summaryBtn.textContent = `${isOpen ? "▾" : "▸"} ${t(b.summaryKey)}`;
            summaryBtn.addEventListener("click", () => {
              this.openBannerDetails.set(b.id, !isOpen);
              this.renderNow?.();
            });
            detailsBox.appendChild(summaryBtn);
            if (isOpen) {
              const p = d.createElement("p");
              p.style.margin = "4px 0 0";
              if (b.strongKey) {
                const st = d.createElement("strong");
                st.textContent = `${t(b.strongKey)} `;
                p.appendChild(st);
              }
              p.appendChild(d.createTextNode(t(b.textKey)));
              detailsBox.appendChild(p);
            }
            subInner.appendChild(detailsBox);
          } else {
            const msgBox = d.createElement("div");
            if (b.strongKey) {
              const st = d.createElement("strong");
              st.textContent = t(b.strongKey);
              msgBox.appendChild(st);
              msgBox.appendChild(d.createTextNode(" – "));
            }
            msgBox.appendChild(d.createTextNode(t(b.textKey)));
            subInner.appendChild(msgBox);
          }

          const metaStr = b.metaText ?? (b.metaKey ? t(b.metaKey) : undefined);
          if (metaStr) {
            const metaSpan = d.createElement("span");
            metaSpan.style.marginLeft = "auto";
            metaSpan.style.whiteSpace = "nowrap";
            metaSpan.style.opacity = "0.85";
            metaSpan.textContent = metaStr;
            subInner.appendChild(metaSpan);
          }

          sub.appendChild(subInner);
          wrap.appendChild(sub);
        }

        return wrap;
      },

      Workspace: (node, regions, shellEl) => {
        const main = d.createElement("main");
        main.className = "usm-workspace";

        const snap = this.opts.store.getSnapshot();
        if (snap.lastProblemCode) {
          main.appendChild(this.createRegistry().FeedbackRegion(snap));
        }
        if (snap.notifications.length > 0) {
          const toastBar = d.createElement("div");
          toastBar.className = "usm-toast-bar";
          toastBar.setAttribute("role", "status");
          const latest = snap.notifications.at(-1)!;
          const toast = d.createElement("div");
          toast.className = "usm-toast";
          toast.textContent = `✓ ${t(latest.key)}`;
          toastBar.appendChild(toast);
          main.appendChild(toastBar);
        }

        if (regions["header"]) {
          if (shellEl) {
            main.appendChild(regions["header"]);
          } else {
            const hdr = d.createElement("header");
            hdr.className = "usm-workspace-header";
            const title = d.createElement("h1");
            title.className = "usm-workspace-title";
            title.textContent = t(node.id ?? "Workspace");
            hdr.appendChild(title);
            hdr.appendChild(regions["header"]);
            main.appendChild(hdr);
          }
        }

        const isStackLayout = node.uiDelta?.layout === "stack";
        const hasSplit = !isStackLayout && Boolean(regions["primary"]) && Boolean(regions["detail"]);
        const body = d.createElement("div");
        body.className = hasSplit ? "usm-workspace-body has-detail" : "usm-workspace-body";
        if (regions["primary"]) body.appendChild(regions["primary"]);
        if (regions["detail"]) body.appendChild(regions["detail"]);
        for (const [key, el] of Object.entries(regions)) {
          if (key !== "header" && key !== "primary" && key !== "detail") {
            body.appendChild(el);
          }
        }
        main.appendChild(body);

        if (!shellEl) {
          return main;
        }
        const appRoot = d.createElement("div");
        appRoot.className = "usm-app-root";
        appRoot.appendChild(shellEl);
        appRoot.appendChild(main);
        return appRoot;
      },

      PageHeader: (node, triggers) => {
        const hdr = d.createElement("header");
        hdr.className = "usm-page-header";
        if (node.id) hdr.setAttribute("data-page-header", node.id);

        const left = d.createElement("div");
        left.style.minWidth = "0";
        const h1 = d.createElement("h1");
        h1.className = "usm-page-heading";
        const headingLabel =
          node.headingText ?? (node.headingKey ? t(node.headingKey) : t(node.id ?? "Page"));
        h1.appendChild(d.createTextNode(headingLabel));
        if (node.badgeValue) {
          h1.appendChild(this.renderStatusBadge(node.badgeValue));
        }
        left.appendChild(h1);

        const subLabel =
          node.subtitleText ?? (node.subtitleKey ? t(node.subtitleKey) : "");
        if (subLabel) {
          const p = d.createElement("p");
          p.className = "usm-page-subtitle";
          p.textContent = subLabel;
          left.appendChild(p);
        }
        hdr.appendChild(left);

        if (triggers.length > 0) {
          const actions = d.createElement("div");
          actions.className = "usm-action-bar";
          for (const btn of triggers) actions.appendChild(btn);
          hdr.appendChild(actions);
        }
        return hdr;
      },

      KpiGrid: (node) => {
        const grid = d.createElement("div");
        grid.className = "usm-kpi-grid";
        for (const kp of node.kpis ?? []) {
          grid.appendChild(this.renderKpiCard(kp));
        }
        return grid;
      },

      Stack: (_node, items) => {
        const div = d.createElement("div");
        div.className = "usm-stack";
        for (const it of items) div.appendChild(it);
        return div;
      },

      Banner: (node, triggers) => {
        const banner = d.createElement("div");
        banner.className = `usm-callout-banner tone-${node.tone ?? "muted"}`;
        banner.setAttribute("role", "status");
        const textWrap = d.createElement("div");
        const headStr = node.headingText ?? (node.headingKey ? t(node.headingKey) : undefined);
        if (headStr) {
          const st = d.createElement("strong");
          st.textContent = `${headStr} `;
          textWrap.appendChild(st);
        }
        const msgStr = node.textValue ?? (node.textKey ? t(node.textKey) : "");
        textWrap.appendChild(d.createTextNode(msgStr));
        banner.appendChild(textWrap);
        if (triggers.length > 0) {
          const bar = d.createElement("div");
          bar.className = "usm-action-bar";
          for (const btn of triggers) bar.appendChild(btn);
          banner.appendChild(bar);
        }
        return banner;
      },

      Tabs: (node, tabs) => {
        const wrap = d.createElement("div");
        if (tabs.length === 0) return wrap;

        const tabKey = node.id ?? "tabs";
        const storedId = this.activeTabs.get(tabKey);
        const activeEntry = tabs.find((tb) => tb.tab.id === storedId) ?? tabs[0]!;
        const activeId = activeEntry.tab.id;

        const bar = d.createElement("div");
        bar.className = "usm-tabs-bar";

        const list = d.createElement("div");
        list.className = "usm-tabs-list";
        list.setAttribute("role", "tablist");

        for (const entry of tabs) {
          const tb: ProjectedTabNode = entry.tab;
          const isAct = tb.id === activeId;
          const btn = d.createElement("button");
          btn.type = "button";
          btn.className = isAct ? "usm-tab-btn active" : "usm-tab-btn";
          btn.setAttribute("role", "tab");
          btn.setAttribute("aria-selected", isAct ? "true" : "false");
          btn.setAttribute("data-tab-id", tb.id);
          btn.appendChild(d.createTextNode(t(tb.labelKey)));
          if (tb.hasDot) {
            const dot = d.createElement("span");
            dot.className = "usm-tab-dot";
            dot.setAttribute("aria-hidden", "true");
            btn.appendChild(dot);
          }
          if (tb.badgeCount && tb.badgeCount > 0) {
            const b = d.createElement("span");
            b.className = "usm-badge";
            b.textContent = String(tb.badgeCount);
            btn.appendChild(b);
          }
          btn.addEventListener("click", () => {
            this.activeTabs.set(tabKey, tb.id);
            this.renderNow?.();
          });
          list.appendChild(btn);
        }
        bar.appendChild(list);

        if (activeEntry.triggers.length > 0) {
          const actBox = d.createElement("div");
          actBox.className = "usm-tab-actions";
          for (const trEl of activeEntry.triggers) actBox.appendChild(trEl);
          bar.appendChild(actBox);
        }

        wrap.appendChild(bar);

        const panel = d.createElement("div");
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("data-active-tab", activeId);
        panel.appendChild(activeEntry.content);
        wrap.appendChild(panel);
        return wrap;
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

      Section: (node, content, triggers) => {
        const sec = d.createElement("section");
        sec.className = "usm-card";
        const headingStr = node.headingText ?? (node.headingKey ? t(node.headingKey) : undefined);
        const placeInFooter = node.uiDelta?.triggerPlacement === "footer";
        if (headingStr || (!placeInFooter && triggers && triggers.length > 0)) {
          const hdr = d.createElement("header");
          hdr.className = "usm-section-header";
          if (headingStr) {
            const h2 = d.createElement("h2");
            h2.className = "usm-section-title";
            h2.textContent = headingStr;
            hdr.appendChild(h2);
          }
          if (!placeInFooter && triggers && triggers.length > 0) {
            const bar = d.createElement("div");
            bar.className = "usm-action-bar";
            for (const btn of triggers) bar.appendChild(btn);
            hdr.appendChild(bar);
          }
          sec.appendChild(hdr);
        }
        if (node.descriptionKey) {
          const desc = d.createElement("p");
          desc.className = "usm-section-desc";
          desc.textContent = t(node.descriptionKey);
          sec.appendChild(desc);
        }
        if (content) {
          const body = d.createElement("div");
          body.className = "usm-section-body";
          body.appendChild(content);
          sec.appendChild(body);
        }
        if (placeInFooter && triggers && triggers.length > 0) {
          const bar = d.createElement("div");
          bar.className = "usm-action-bar";
          bar.style.marginTop = "14px";
          for (const btn of triggers) bar.appendChild(btn);
          sec.appendChild(bar);
        }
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

      Collection: (node, triggers) => {
        const card = d.createElement("section");
        card.className = "usm-card";

        const headingStr = node.headingText ?? (node.headingKey ? t(node.headingKey) : undefined);
        if (headingStr || (triggers && triggers.length > 0)) {
          const hdr = d.createElement("header");
          hdr.className = "usm-section-header";
          if (headingStr) {
            const h2 = d.createElement("h2");
            h2.className = "usm-section-title";
            h2.textContent = headingStr;
            hdr.appendChild(h2);
          }
          if (triggers && triggers.length > 0) {
            const bar = d.createElement("div");
            bar.className = "usm-action-bar";
            for (const btn of triggers) bar.appendChild(btn);
            hdr.appendChild(bar);
          }
          card.appendChild(hdr);
        }
        if (node.descriptionKey) {
          const desc = d.createElement("p");
          desc.className = "usm-section-desc";
          desc.textContent = t(node.descriptionKey);
          card.appendChild(desc);
        }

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
              const idField = node.rowIdField ?? "id";
              const rowTargetId = row[idField];
              if (rowTargetId !== undefined && rowTargetId !== null && String(rowTargetId) !== "") {
                tr.className = "clickable";
                tr.tabIndex = 0;
                const fireRow = (): void => {
                  void this.opts.machine.dispatch({
                    bindingId: node.rowIntent!,
                    payload: { value: rowTargetId }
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
            }
            for (const col of node.columns ?? []) {
              const td = d.createElement("td");
              const val = row[col];
              if (typeof val === "number") td.className = "num";
              const sem = node.columnSemantics?.[col];
              const widget = node.uiDelta?.widgets?.[col];
              td.appendChild(
                widget
                  ? this.renderWidgetValue(widget, col, val, row)
                  : this.formatDisplayValue(col, val, row, sem)
              );
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
          }
        }
        table.appendChild(tbody);
        const tblWrap = d.createElement("div");
        tblWrap.className = "usm-table-wrap";
        tblWrap.appendChild(table);
        card.appendChild(tblWrap);
        return card;
      },

      ReadView: (node, triggers) => {
        const card = d.createElement("section");
        card.className = "usm-card";

        const headingStr = node.headingText ?? (node.headingKey ? t(node.headingKey) : undefined);
        const headerTriggers = node.uiDelta?.triggerPlacement === "header";
        if (headingStr || (headerTriggers && triggers.length > 0)) {
          const hdr = d.createElement("header");
          hdr.className = "usm-section-header";
          if (headingStr) {
            const h2 = d.createElement("h2");
            h2.className = "usm-section-title";
            h2.textContent = headingStr;
            hdr.appendChild(h2);
          }
          if (headerTriggers && triggers.length > 0) {
            const bar = d.createElement("div");
            bar.className = "usm-action-bar";
            for (const btn of triggers) bar.appendChild(btn);
            hdr.appendChild(bar);
          }
          card.appendChild(hdr);
        }
        if (node.descriptionKey) {
          const desc = d.createElement("p");
          desc.className = "usm-section-desc";
          desc.textContent = t(node.descriptionKey);
          card.appendChild(desc);
        }

        const snap = this.opts.store.getSnapshot();
        const modelRow = (node.model ? (snap.bundle[node.model] as JsonObj | undefined) : undefined) ?? {};
        const groups: readonly {
          readonly id: string;
          readonly headingKey?: string;
          readonly fields: readonly ProjectedFieldNode[];
        }[] =
          node.groups && node.groups.length > 0
            ? node.groups
            : [{ id: "details", fields: (node.fields ?? []).filter((f) => f.visible) }];

        for (const grp of groups) {
          if (grp.headingKey) {
            const gh = d.createElement("h3");
            gh.style.fontSize = "0.94rem";
            gh.style.fontWeight = "600";
            gh.style.margin = "12px 0 8px";
            gh.textContent = t(grp.headingKey);
            card.appendChild(gh);
          }

          let currentDl: HTMLElement | null = null;
          for (const f of grp.fields) {
            if (!f.visible) continue;
            if (f.customWidget && BLOCK_WIDGETS.has(f.customWidget)) {
              currentDl = null;
              const blockWrap = d.createElement("div");
              blockWrap.style.marginBottom = "12px";
              blockWrap.appendChild(
                this.renderWidgetValue(f.customWidget, f.name, f.value, modelRow, node)
              );
              card.appendChild(blockWrap);
            } else {
              if (!currentDl) {
                currentDl = d.createElement("dl");
                currentDl.className = "usm-dl";
                card.appendChild(currentDl);
              }
              const dt = d.createElement("dt");
              dt.textContent = t(f.labelKey);
              const dd = d.createElement("dd");
              dd.appendChild(
                f.customWidget
                  ? this.renderWidgetValue(f.customWidget, f.name, f.value, modelRow, node)
                  : this.formatDisplayValue(f.name, f.value, modelRow, f.semantics, true)
              );
              currentDl.appendChild(dt);
              currentDl.appendChild(dd);
            }
          }
        }

        if (!headerTriggers && triggers.length > 0) {
          const bar = d.createElement("div");
          bar.className = "usm-action-bar";
          bar.style.marginTop = "14px";
          for (const btn of triggers) bar.appendChild(btn);
          card.appendChild(bar);
        }
        return card;
      },

      Form: (node, fields, triggers) => {
        const form = d.createElement("form");
        const isInline = Boolean(node.uiDelta?.inlineFilter);
        form.className = isInline ? "usm-form usm-form-inline" : "usm-form";
        form.addEventListener("submit", (e) => e.preventDefault());
        const cols = node.uiDelta?.formColumns;
        if (!isInline && cols && cols >= 2) {
          const grid = d.createElement("div");
          grid.className = cols >= 4 ? "usm-form-grid cols-4" : "usm-form-grid cols-2";
          for (const fEl of fields) grid.appendChild(fEl);
          form.appendChild(grid);
        } else {
          for (const fEl of fields) form.appendChild(fEl);
        }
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

      const projectedTree = this.opts.projector.project();
      if (projectedTree.theme?.preset === "stone") {
        container.className = container.className
          ? container.className.includes("usm-theme-stone")
            ? container.className
            : `${container.className} usm-theme-stone`
          : "usm-theme-stone";
      }
      if (projectedTree.theme?.tokens) {
        const tokenMap: Readonly<Record<string, string>> = {
          primary: "--usm-primary",
          primaryForeground: "--usm-primary-fg",
          background: "--usm-bg",
          surface: "--usm-surface",
          mutedSurface: "--usm-muted-bg",
          border: "--usm-border",
          text: "--usm-text",
          mutedText: "--usm-muted",
          radius: "--usm-radius"
        };
        for (const [tk, tv] of Object.entries(projectedTree.theme.tokens)) {
          const cssVar = tokenMap[tk] ?? (tk.startsWith("--") ? tk : `--usm-${tk}`);
          if (typeof container.style.setProperty === "function") {
            container.style.setProperty(cssVar, tv);
          } else {
            (container.style as unknown as Record<string, string>)[cssVar] = tv;
          }
        }
      }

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

  private renderStatusBadge(rawStatus: string): HTMLElement {
    const d = this.doc;
    const badge = d.createElement("span");
    badge.className = `usm-badge usm-badge-${rawStatus}`;
    const key = `status.${rawStatus}`;
    const label =
      this.activeMessages && Object.hasOwn(this.activeMessages, key)
        ? this.activeMessages[key]!
        : Object.hasOwn(BUILTIN_FALLBACK_MESSAGES, key)
          ? BUILTIN_FALLBACK_MESSAGES[key]!
          : rawStatus;
    badge.textContent = label;
    return badge;
  }

  private renderProgressBar(
    share: number,
    marker?: number,
    toneOverride?: "good" | "warn" | "error"
  ): HTMLElement {
    const d = this.doc;
    const clampedShare = Number.isFinite(share) ? Math.max(0, share) : 0;
    const maxScale = Math.max(1.2, clampedShare);
    const widthPct = Math.min(100, (Math.min(clampedShare, maxScale) / maxScale) * 100);
    const fullAtPct = (1 / maxScale) * 100;
    const tone = toneOverride ?? (clampedShare < (marker ?? 0.8) ? "warn" : "good");

    const bar = d.createElement("div");
    bar.className = "usm-bar";
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", `${(clampedShare * 100).toFixed(1)} %`);

    const fill = d.createElement("div");
    fill.className = `usm-bar-fill tone-${tone}`;
    fill.style.width = `${widthPct.toFixed(1)}%`;
    bar.appendChild(fill);

    const fullTick = d.createElement("div");
    fullTick.className = "usm-bar-tick full";
    fullTick.style.left = `${fullAtPct.toFixed(1)}%`;
    bar.appendChild(fullTick);

    if (marker !== undefined && Number.isFinite(marker)) {
      const mTick = d.createElement("div");
      mTick.className = "usm-bar-tick";
      mTick.style.left = `${((marker / maxScale) * 100).toFixed(1)}%`;
      bar.appendChild(mTick);
    }
    return bar;
  }

  private renderKpiCard(kp: ProjectedKpiNode): HTMLElement {
    const d = this.doc;
    const t = (k: string): string => humanizeKey(k, this.activeMessages);
    const card = d.createElement("div");
    card.className = "usm-kpi-card";
    card.setAttribute("data-kpi-id", kp.id);

    const lbl = d.createElement("div");
    lbl.className = "usm-kpi-label";
    lbl.textContent = t(kp.labelKey);
    card.appendChild(lbl);

    const valDiv = d.createElement("div");
    valDiv.className =
      kp.tone && kp.tone !== "neutral" ? `usm-kpi-value tone-${kp.tone}` : "usm-kpi-value";
    let formattedVal = "—";
    if (kp.rawValue !== undefined && kp.rawValue !== null && kp.rawValue !== "") {
      if (kp.format === "chf" && typeof kp.rawValue === "number") {
        formattedVal = `CHF ${formatChfNumber(kp.rawValue, 0)}`;
      } else if (kp.format === "percent" && typeof kp.rawValue === "number") {
        formattedVal = `${(kp.rawValue * 100).toFixed(1)} %`;
      } else if (kp.format === "number" && typeof kp.rawValue === "number") {
        formattedVal = formatChfNumber(kp.rawValue, Number.isInteger(kp.rawValue) ? 0 : 1);
      } else if (kp.format === "dateCh" && typeof kp.rawValue === "string") {
        formattedVal = formatDateCh(kp.rawValue);
      } else {
        formattedVal = String(kp.rawValue);
      }
    }
    valDiv.textContent = formattedVal;
    card.appendChild(valDiv);

    if (kp.segments && kp.segments.length > 0) {
      const segBar = d.createElement("div");
      segBar.className = "usm-segments-bar";
      for (const seg of kp.segments) {
        const s = d.createElement("span");
        s.className = `usm-seg-${seg.tone}`;
        s.style.flex = String(seg.count);
        if (seg.label) s.setAttribute("title", `${seg.label}: ${seg.count}`);
        segBar.appendChild(s);
      }
      card.appendChild(segBar);
    } else if (kp.barShare !== undefined) {
      const barTone =
        kp.tone === "good" || kp.tone === "warn" || kp.tone === "error" ? kp.tone : undefined;
      card.appendChild(this.renderProgressBar(kp.barShare, kp.barMarker, barTone));
    }

    const noteStr = kp.noteText ?? (kp.noteKey ? t(kp.noteKey) : "");
    if (noteStr) {
      const noteEl = d.createElement("div");
      noteEl.className = "usm-kpi-note";
      noteEl.textContent = noteStr;
      card.appendChild(noteEl);
    }
    return card;
  }

  private renderWidgetValue(
    widget: string,
    fieldName: string,
    val: unknown,
    rowContext: JsonObj,
    ownerNode?: ProjectedSurfaceNode
  ): Node {
    const d = this.doc;
    const t = (k: string): string => humanizeKey(k, this.activeMessages);

    if (widget === "status-badge") {
      if (val === undefined || val === null || val === "") return d.createTextNode("—");
      return this.renderStatusBadge(String(val));
    }
    if (widget === "chf") {
      if (typeof val !== "number" || !Number.isFinite(val)) return d.createTextNode("—");
      const span = d.createElement("span");
      span.textContent = `CHF ${formatChfNumber(val, 0)}`;
      if (val < 0) span.style.color = "#b91c1c";
      return span;
    }
    if (widget === "percent") {
      if (typeof val !== "number" || !Number.isFinite(val)) return d.createTextNode("—");
      return d.createTextNode(`${(val * 100).toFixed(1)} %`);
    }
    if (widget === "date-ch") {
      if (!val) return d.createTextNode("—");
      return d.createTextNode(formatDateCh(String(val)));
    }
    if (widget === "progress-bar") {
      if (typeof val !== "number" || !Number.isFinite(val)) return d.createTextNode("—");
      const box = d.createElement("div");
      box.style.minWidth = "110px";
      const pct = d.createElement("div");
      pct.style.fontSize = "0.76rem";
      pct.style.textAlign = "center";
      pct.textContent = `${(val * 100).toFixed(0)} %`;
      box.appendChild(pct);
      box.appendChild(this.renderProgressBar(val, 0.8));
      return box;
    }

    if (widget === "finding-list") {
      const items = Array.isArray(val)
        ? val.filter((it): it is JsonObj => Boolean(it && typeof it === "object"))
        : [];
      if (items.length === 0) {
        const ok = d.createElement("p");
        ok.style.margin = "0";
        ok.style.fontSize = "0.875rem";
        ok.style.color = "#047857";
        ok.style.fontWeight = "500";
        ok.textContent = `✓ ${t("common.noFindings")}`;
        return ok;
      }

      const byRule = new Map<string, JsonObj[]>();
      for (const f of items) {
        const rKey = String(f["rule"] ?? f["key"] ?? f["title"] ?? "finding");
        const arr = byRule.get(rKey) ?? [];
        arr.push(f);
        byRule.set(rKey, arr);
      }

      const ul = d.createElement("ul");
      ul.className = "usm-finding-list";
      for (const [ruleId, group] of byRule.entries()) {
        const first = group[0]!;
        const sev = String(first["severity"] ?? "info");
        const li = d.createElement("li");
        li.className = `usm-finding-card sev-${sev}`;

        const head = d.createElement("div");
        head.className = "usm-finding-head";

        const pill = d.createElement("span");
        pill.className = `usm-sev-pill sev-${sev}`;
        pill.textContent = t(`severity.${sev}`);
        head.appendChild(pill);

        const title = d.createElement("span");
        title.style.fontWeight = "600";
        title.style.fontSize = "0.875rem";
        title.textContent = String(first["title"] ?? ruleId);
        head.appendChild(title);

        if (group.length > 1) {
          const cnt = d.createElement("span");
          cnt.style.fontSize = "0.75rem";
          cnt.style.color = "var(--usm-muted)";
          cnt.textContent = `${group.length}×`;
          head.appendChild(cnt);
        }

        if (first["state"] === "justified") {
          head.appendChild(this.renderStatusBadge("approved"));
        }

        const src = String(first["source"] ?? "");
        if (src) {
          const srcSpan = d.createElement("span");
          srcSpan.style.marginLeft = "auto";
          srcSpan.style.fontSize = "0.76rem";
          srcSpan.style.color = "var(--usm-muted)";
          srcSpan.textContent = src;
          head.appendChild(srcSpan);
        }
        li.appendChild(head);

        const remedy = String(first["remedy"] ?? "");
        if (remedy) {
          const remP = d.createElement("p");
          remP.style.margin = "5px 0 0";
          remP.style.fontSize = "0.84rem";
          remP.style.color = "var(--usm-muted)";
          const w = d.createElement("strong");
          w.textContent = `${t("common.whatToDo")} `;
          remP.appendChild(w);
          remP.appendChild(d.createTextNode(remedy));
          li.appendChild(remP);
        }

        const groupKey = `${fieldName}::${ruleId}`;
        const isExpanded = this.expandedFindingGroups.has(groupKey);
        if (group.length === 1) {
          const txt = d.createElement("p");
          txt.style.margin = "5px 0 0";
          txt.style.fontSize = "0.86rem";
          txt.textContent = String(first["text"] ?? "");
          li.appendChild(txt);
          const just = first["justification"] as JsonObj | undefined;
          if (just && just["text"]) {
            const jp = d.createElement("p");
            jp.style.margin = "4px 0 0";
            jp.style.fontSize = "0.8rem";
            jp.style.color = "#065f46";
            jp.textContent = `✓ Begründet (${String(just["actor"] ?? "")}): ${String(just["text"])}`;
            li.appendChild(jp);
          }
        } else if (isExpanded) {
          const subUl = d.createElement("ul");
          subUl.style.margin = "6px 0 0";
          subUl.style.paddingLeft = "18px";
          subUl.style.fontSize = "0.85rem";
          for (const item of group.slice(0, 25)) {
            const subLi = d.createElement("li");
            subLi.textContent = String(item["text"] ?? "");
            subUl.appendChild(subLi);
          }
          li.appendChild(subUl);
          const lessBtn = d.createElement("button");
          lessBtn.type = "button";
          lessBtn.style.background = "transparent";
          lessBtn.style.border = "none";
          lessBtn.style.padding = "4px 0 0";
          lessBtn.style.fontSize = "0.82rem";
          lessBtn.style.textDecoration = "underline";
          lessBtn.style.cursor = "pointer";
          lessBtn.textContent = t("common.showLess");
          lessBtn.addEventListener("click", () => {
            this.expandedFindingGroups.delete(groupKey);
            this.renderNow?.();
          });
          li.appendChild(lessBtn);
        } else {
          const txt = d.createElement("p");
          txt.style.margin = "5px 0 0";
          txt.style.fontSize = "0.85rem";
          txt.style.color = "var(--usm-muted)";
          txt.appendChild(d.createTextNode(`${String(first["text"] ?? "")} `));
          const moreBtn = d.createElement("button");
          moreBtn.type = "button";
          moreBtn.style.background = "transparent";
          moreBtn.style.border = "none";
          moreBtn.style.padding = "0";
          moreBtn.style.fontSize = "0.82rem";
          moreBtn.style.textDecoration = "underline";
          moreBtn.style.cursor = "pointer";
          moreBtn.textContent = t("common.showAll");
          moreBtn.addEventListener("click", () => {
            this.expandedFindingGroups.add(groupKey);
            this.renderNow?.();
          });
          txt.appendChild(moreBtn);
          li.appendChild(txt);
        }

        ul.appendChild(li);
      }
      return ul;
    }

    if (widget === "step-path") {
      const steps = Array.isArray(val)
        ? val.filter((it): it is JsonObj => Boolean(it && typeof it === "object"))
        : [];
      const total = steps.length;
      const done = steps.filter((s) => Boolean(s["done"])).length;
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;

      const wrap = d.createElement("div");
      wrap.style.display = "flex";
      wrap.style.flexDirection = "column";
      wrap.style.gap = "14px";

      const topRow = d.createElement("div");
      topRow.style.display = "flex";
      topRow.style.flexWrap = "wrap";
      topRow.style.alignItems = "center";
      topRow.style.gap = "18px";

      const ring = d.createElement("div");
      ring.className = "usm-ring";
      ring.style.background = `conic-gradient(#10b981 0% ${pct}%, var(--usm-border) ${pct}% 100%)`;
      const ringInner = d.createElement("div");
      ringInner.className = "usm-ring-inner";
      ringInner.textContent = `${done}/${total}`;
      ring.appendChild(ringInner);
      topRow.appendChild(ring);

      const summaryTxt = d.createElement("div");
      const titleP = d.createElement("div");
      titleP.style.fontWeight = "600";
      titleP.style.fontSize = "0.96rem";
      titleP.textContent = `${done} / ${total} ${t("common.stepsDone")}`;
      summaryTxt.appendChild(titleP);
      const handedIn = rowContext["handedInAt"];
      if (handedIn) {
        const subP = d.createElement("div");
        subP.style.fontSize = "0.84rem";
        subP.style.color = "#047857";
        subP.textContent = `${t("status.handed_in")}: ${formatDateCh(String(handedIn))}`;
        summaryTxt.appendChild(subP);
      }
      topRow.appendChild(summaryTxt);

      const ol = d.createElement("ol");
      ol.style.listStyle = "none";
      ol.style.margin = "0";
      ol.style.padding = "0 0 0 18px";
      ol.style.borderLeft = "1px solid var(--usm-border)";
      ol.style.display = "flex";
      ol.style.flexDirection = "column";
      ol.style.gap = "5px";
      for (const st of steps) {
        const isDone = Boolean(st["done"]);
        const li = d.createElement("li");
        li.style.display = "flex";
        li.style.alignItems = "center";
        li.style.gap = "8px";
        li.style.fontSize = "0.86rem";
        const dot = d.createElement("span");
        dot.className = isDone ? "usm-matrix-dot done" : "usm-matrix-dot open";
        dot.style.width = "10px";
        dot.style.height = "10px";
        li.appendChild(dot);
        const lbl = d.createElement("span");
        lbl.style.color = isDone ? "#065f46" : "#92400e";
        lbl.style.fontWeight = isDone ? "500" : "600";
        lbl.textContent = `${String(st["label"] ?? st["id"] ?? "")}${st["note"] ? ` · ${String(st["note"])}` : ""}`;
        li.appendChild(lbl);
        ol.appendChild(li);
      }
      topRow.appendChild(ol);
      wrap.appendChild(topRow);
      return wrap;
    }

    if (widget === "checklist-matrix") {
      const rows = Array.isArray(val)
        ? val.filter((it): it is JsonObj => Boolean(it && typeof it === "object"))
        : [];
      const pointsDef = [
        {
          id: "entries",
          label: t("matrix.entries"),
          check: (r: JsonObj) => Number(r["gross"] ?? 0) > 0 || r["status"] === "approved"
        },
        {
          id: "klr",
          label: t("matrix.klr"),
          check: (r: JsonObj) => r["margin4"] !== undefined && r["margin4"] !== null
        },
        {
          id: "enclosures",
          label: t("matrix.enclosures"),
          check: (r: JsonObj) => Boolean(r["enclosuresComplete"])
        },
        {
          id: "errors",
          label: t("matrix.errorsFree"),
          check: (r: JsonObj) =>
            r["status"] !== "missing" && Number(r["errorCount"] ?? 0) === 0
        },
        {
          id: "submitted",
          label: t("matrix.submitted"),
          check: (r: JsonObj) => r["status"] === "submitted" || r["status"] === "approved"
        },
        {
          id: "approved",
          label: t("matrix.approved"),
          check: (r: JsonObj) => r["status"] === "approved"
        }
      ];

      const outer = d.createElement("div");
      const tblWrap = d.createElement("div");
      tblWrap.className = "usm-table-wrap";
      const tbl = d.createElement("table");
      tbl.className = "usm-table";

      const thead = d.createElement("thead");
      const hr = d.createElement("tr");
      const orgTh = d.createElement("th");
      orgTh.textContent = t("common.organisation");
      hr.appendChild(orgTh);
      for (const pt of pointsDef) {
        const th = d.createElement("th");
        th.className = "center";
        th.textContent = pt.label;
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      tbl.appendChild(thead);

      const tbody = d.createElement("tbody");
      for (const row of rows) {
        const tr = d.createElement("tr");
        const repId = row["reportId"] ?? row[ownerNode?.rowIdField ?? "id"];
        const canJump =
          Boolean(ownerNode?.rowIntent) && repId !== undefined && repId !== null && String(repId) !== "";
        const jump = (): void => {
          if (canJump && ownerNode?.rowIntent) {
            void this.opts.machine.dispatch({
              bindingId: ownerNode.rowIntent,
              payload: { value: repId }
            });
          }
        };

        const nameTd = d.createElement("td");
        if (canJump) {
          const linkBtn = d.createElement("button");
          linkBtn.type = "button";
          linkBtn.style.background = "transparent";
          linkBtn.style.border = "none";
          linkBtn.style.padding = "0";
          linkBtn.style.font = "inherit";
          linkBtn.style.fontWeight = "600";
          linkBtn.style.cursor = "pointer";
          linkBtn.style.textAlign = "left";
          linkBtn.style.textDecoration = "underline";
          linkBtn.style.textUnderlineOffset = "2px";
          linkBtn.textContent = String(row["name"] ?? row["organisationId"] ?? "");
          linkBtn.addEventListener("click", jump);
          nameTd.appendChild(linkBtn);
        } else {
          const span = d.createElement("span");
          span.style.fontWeight = "500";
          span.textContent = String(row["name"] ?? row["organisationId"] ?? "");
          nameTd.appendChild(span);
        }
        if (row["role"] === "umbrella") {
          const doBadge = d.createElement("span");
          doBadge.className = "usm-badge";
          doBadge.style.marginLeft = "6px";
          doBadge.textContent = "DO";
          nameTd.appendChild(doBadge);
        }
        tr.appendChild(nameTd);

        for (const pt of pointsDef) {
          const td = d.createElement("td");
          td.className = "center";
          const isDone = pt.check(row);
          const dot = d.createElement(canJump ? "button" : "span");
          if (canJump) (dot as HTMLButtonElement).type = "button";
          dot.className = isDone ? "usm-matrix-dot done" : "usm-matrix-dot open";
          if (canJump) dot.style.cursor = "pointer";
          const title = `${String(row["name"] ?? "")} — ${pt.label}: ${isDone ? t("common.done") : t("common.open")}`;
          dot.setAttribute("title", title);
          dot.setAttribute("aria-label", title);
          if (canJump) dot.addEventListener("click", jump);
          td.appendChild(dot);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      tblWrap.appendChild(tbl);
      outer.appendChild(tblWrap);

      const legend = d.createElement("p");
      legend.style.margin = "10px 0 0";
      legend.style.fontSize = "0.76rem";
      legend.style.color = "var(--usm-muted)";
      legend.style.display = "flex";
      legend.style.gap = "16px";
      legend.style.alignItems = "center";
      for (const [cls, lbl] of [
        ["done", t("common.done")],
        ["open", t("common.open")]
      ] as const) {
        const item = d.createElement("span");
        item.style.display = "inline-flex";
        item.style.alignItems = "center";
        item.style.gap = "6px";
        const c = d.createElement("span");
        c.className = `usm-matrix-dot ${cls}`;
        c.style.width = "10px";
        c.style.height = "10px";
        item.appendChild(c);
        item.appendChild(d.createTextNode(lbl));
        legend.appendChild(item);
      }
      outer.appendChild(legend);
      return outer;
    }

    if (widget === "settlement-table") {
      if (!val || typeof val !== "object" || Array.isArray(val)) return d.createTextNode("—");
      const s = val as JsonObj;
      const lines = Array.isArray(s["lines"])
        ? (s["lines"] as readonly JsonObj[])
        : [];
      const reductions = Array.isArray(s["reductions"])
        ? (s["reductions"] as readonly JsonObj[])
        : [];

      const tblWrap = d.createElement("div");
      tblWrap.className = "usm-table-wrap";
      const tbl = d.createElement("table");
      tbl.className = "usm-table";

      const thead = d.createElement("thead");
      const hr = d.createElement("tr");
      for (const [colKey, align] of [
        ["settlement.service", ""],
        ["settlement.group", "center"],
        ["settlement.unitsIv", "num"],
        ["settlement.unitsAhv", "num"],
        ["settlement.rate", "num"],
        ["settlement.amount", "num"]
      ] as const) {
        const th = d.createElement("th");
        if (align) th.className = align;
        th.textContent = t(colKey);
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      tbl.appendChild(thead);

      const tbody = d.createElement("tbody");
      for (const ln of lines) {
        const tr = d.createElement("tr");
        const catId = String(ln["category"] ?? ln["id"] ?? "");
        const tdCat = d.createElement("td");
        tdCat.textContent =
          this.activeMessages && Object.hasOwn(this.activeMessages, `category.${catId}`)
            ? this.activeMessages[`category.${catId}`]!
            : t(catId);
        tr.appendChild(tdCat);

        const tdGrp = d.createElement("td");
        tdGrp.className = "center";
        const grpBadge = d.createElement("span");
        grpBadge.className = "usm-badge";
        grpBadge.textContent = String(ln["group"] ?? "A");
        tdGrp.appendChild(grpBadge);
        tr.appendChild(tdGrp);

        for (const numVal of [
          Number(ln["unitsIV"] ?? 0),
          Number(ln["unitsAHV"] ?? 0),
          Number(ln["rate"] ?? 0),
          Number(ln["amount"] ?? 0)
        ]) {
          const td = d.createElement("td");
          td.className = "num";
          td.textContent = formatChfNumber(numVal, Number.isInteger(numVal) ? 0 : 2);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }

      const grossRow = d.createElement("tr");
      grossRow.className = "group-row";
      const gLbl = d.createElement("td");
      gLbl.colSpan = 5;
      gLbl.textContent = t("settlement.grossTotal");
      const gVal = d.createElement("td");
      gVal.className = "num";
      gVal.textContent = `CHF ${formatChfNumber(Number(s["gross"] ?? 0), 0)}`;
      grossRow.appendChild(gLbl);
      grossRow.appendChild(gVal);
      tbody.appendChild(grossRow);

      for (const red of reductions) {
        const rTr = d.createElement("tr");
        const rLbl = d.createElement("td");
        rLbl.colSpan = 5;
        rLbl.style.color = "#b45309";
        rLbl.textContent = `− ${String(red["text"] ?? red["rule"] ?? "Kappung")}`;
        const rVal = d.createElement("td");
        rVal.className = "num";
        rVal.style.color = "#b45309";
        rVal.textContent = `− CHF ${formatChfNumber(Number(red["amount"] ?? 0), 0)}`;
        rTr.appendChild(rLbl);
        rTr.appendChild(rVal);
        tbody.appendChild(rTr);
      }

      const netRow = d.createElement("tr");
      netRow.className = "total-row";
      const nLbl = d.createElement("td");
      nLbl.colSpan = 5;
      const capNum = s["cap"] !== undefined && s["cap"] !== null ? Number(s["cap"]) : undefined;
      nLbl.textContent =
        capNum !== undefined
          ? `${t("settlement.netPayable")} (${t("settlement.cap")}: CHF ${formatChfNumber(capNum, 0)})`
          : t("settlement.netPayable");
      const nVal = d.createElement("td");
      nVal.className = "num";
      nVal.textContent = `CHF ${formatChfNumber(Number(s["net"] ?? 0), 0)}`;
      netRow.appendChild(nLbl);
      netRow.appendChild(nVal);
      tbody.appendChild(netRow);

      tbl.appendChild(tbody);
      tblWrap.appendChild(tbl);
      return tblWrap;
    }

    if (widget === "klr-matrix") {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        const empty = d.createElement("p");
        empty.style.margin = "0";
        empty.style.color = "var(--usm-muted)";
        empty.style.fontSize = "0.875rem";
        empty.textContent = t("klr.empty");
        return empty;
      }
      const ca = val as JsonObj;
      const matrix = (ca["matrix"] as JsonObj | undefined) ?? ca;
      const costsObj = (matrix["costs"] as JsonObj | undefined) ?? {};
      const revMatrix = (matrix["revenues"] as JsonObj | undefined) ?? {};
      const costObjectsSum = (ca["costObjects"] as JsonObj | undefined) ?? {};
      const keyFigs = (rowContext["keyFigures"] as JsonObj | undefined) ?? {};
      const perUnitMap = (keyFigs["costPerUnit"] as JsonObj | undefined) ?? {};

      const container = d.createElement("div");
      container.className = "usm-stack";

      // 1. Expense & Revenue Reconciliation Table (FiBu - Abgrenzung - Gemeinkosten = Kostenträger)
      const tblWrap = d.createElement("div");
      tblWrap.className = "usm-table-wrap";
      const tbl = d.createElement("table");
      tbl.className = "usm-table";
      const thead = d.createElement("thead");
      const hr = d.createElement("tr");
      for (const [k, align] of [
        ["klr.line", ""],
        ["klr.ledger", "num"],
        ["klr.delimitation", "num"],
        ["klr.overhead", "num"],
        ["klr.assigned", "num"],
        ["klr.balance", "center"]
      ] as const) {
        const th = d.createElement("th");
        if (align) th.className = align;
        th.textContent = t(k);
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      tbl.appendChild(thead);

      const tbody = d.createElement("tbody");
      for (const costKey of ["personnel", "fees", "material"] as const) {
        const r = (costsObj[costKey] as JsonObj | undefined) ?? {};
        const ledger = Number(r["ledger"] ?? 0);
        const delim = Number(r["delimitation"] ?? 0);
        const ovh = Number(r["overhead"] ?? 0);
        const byObj = (r["byCostObject"] as JsonObj | undefined) ?? {};
        const assigned = Object.values(byObj).reduce<number>((a, b) => a + Number(b ?? 0), 0);
        const diff = Math.abs(ledger - delim - ovh - assigned);

        const tr = d.createElement("tr");
        const tdName = d.createElement("td");
        tdName.style.fontWeight = "500";
        tdName.textContent = t(`klr.${costKey}`);
        tr.appendChild(tdName);
        for (const n of [ledger, delim, ovh, assigned]) {
          const td = d.createElement("td");
          td.className = "num";
          td.textContent = formatChfNumber(n, 0);
          tr.appendChild(td);
        }
        const tdOk = d.createElement("td");
        tdOk.className = "center";
        tdOk.appendChild(this.renderStatusBadge(diff < 0.5 ? "approved" : "rejected"));
        tr.appendChild(tdOk);
        tbody.appendChild(tr);
      }
      for (const revKey of [
        "serviceRevenue",
        "ivAhvContribution",
        "publicFunding",
        "earmarkedDonations",
        "allocatedDonations"
      ] as const) {
        const r = (revMatrix[revKey] as JsonObj | undefined) ?? {};
        const ledger = Number(r["ledger"] ?? 0);
        const delim = Number(r["delimitation"] ?? 0);
        const byObj = (r["byCostObject"] as JsonObj | undefined) ?? {};
        const assigned = Object.values(byObj).reduce<number>((a, b) => a + Number(b ?? 0), 0);
        if (ledger === 0 && delim === 0 && assigned === 0) continue;
        const diff = Math.abs(ledger - delim - assigned);
        const tr = d.createElement("tr");
        const tdName = d.createElement("td");
        tdName.textContent = t(`klr.${revKey}`);
        tr.appendChild(tdName);
        for (const n of [ledger, delim, 0, assigned]) {
          const td = d.createElement("td");
          td.className = "num";
          td.textContent = formatChfNumber(n, 0);
          tr.appendChild(td);
        }
        const tdOk = d.createElement("td");
        tdOk.className = "center";
        tdOk.appendChild(this.renderStatusBadge(diff < 0.5 ? "approved" : "rejected"));
        tr.appendChild(tdOk);
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      tblWrap.appendChild(tbl);
      container.appendChild(tblWrap);

      // 2. Full Cost per Cost Object vs. BSV Reference Value
      const coKeys = Object.keys(costObjectsSum);
      if (coKeys.length > 0) {
        const coWrap = d.createElement("div");
        coWrap.className = "usm-table-wrap";
        const coTbl = d.createElement("table");
        coTbl.className = "usm-table";
        const coHead = d.createElement("thead");
        const coHr = d.createElement("tr");
        for (const [k, align] of [
          ["klr.costObject", ""],
          ["klr.fullCost", "num"],
          ["klr.units", "num"],
          ["klr.perUnit", "num"],
          ["klr.reference", "num"]
        ] as const) {
          const th = d.createElement("th");
          if (align) th.className = align;
          th.textContent = t(k);
          coHr.appendChild(th);
        }
        coHead.appendChild(coHr);
        coTbl.appendChild(coHead);
        const coBody = d.createElement("tbody");
        for (const coId of coKeys) {
          const fullVal = Number(costObjectsSum[coId] ?? 0);
          const pu = (perUnitMap[coId] as JsonObj | undefined) ?? {};
          const units = pu["units"] !== undefined ? Number(pu["units"]) : undefined;
          const perUnit = pu["perUnit"] !== undefined ? Number(pu["perUnit"]) : undefined;
          const refVal = pu["reference"] !== undefined ? Number(pu["reference"]) : undefined;
          const overRef =
            perUnit !== undefined && refVal !== undefined && refVal > 0 && perUnit > refVal * 1.1;

          const tr = d.createElement("tr");
          const tdId = d.createElement("td");
          tdId.textContent =
            this.activeMessages && Object.hasOwn(this.activeMessages, `category.${coId}`)
              ? this.activeMessages[`category.${coId}`]!
              : t(coId);
          tr.appendChild(tdId);

          const tdFull = d.createElement("td");
          tdFull.className = "num";
          tdFull.textContent = formatChfNumber(fullVal, 0);
          tr.appendChild(tdFull);

          const tdUnits = d.createElement("td");
          tdUnits.className = "num";
          tdUnits.textContent = units !== undefined ? formatChfNumber(units, 1) : "—";
          tr.appendChild(tdUnits);

          const tdPu = d.createElement("td");
          tdPu.className = "num";
          if (overRef) {
            tdPu.style.color = "#b45309";
            tdPu.style.fontWeight = "600";
          }
          tdPu.textContent = perUnit !== undefined && (units ?? 0) > 0 ? formatChfNumber(perUnit, 2) : "—";
          tr.appendChild(tdPu);

          const tdRef = d.createElement("td");
          tdRef.className = "num";
          tdRef.style.color = "var(--usm-muted)";
          tdRef.textContent = refVal !== undefined ? formatChfNumber(refVal, 0) : "—";
          tr.appendChild(tdRef);
          coBody.appendChild(tr);
        }
        coTbl.appendChild(coBody);
        coWrap.appendChild(coTbl);
        container.appendChild(coWrap);
      }

      return container;
    }

    if (widget === "conversation-thread") {
      const msgs = Array.isArray(val)
        ? val.filter((it): it is JsonObj => Boolean(it && typeof it === "object"))
        : [];
      if (msgs.length === 0) {
        const p = d.createElement("p");
        p.style.margin = "0";
        p.style.fontSize = "0.875rem";
        p.style.color = "var(--usm-muted)";
        p.textContent = t("common.emptyCollection");
        return p;
      }
      const box = d.createElement("div");
      box.className = "usm-thread";
      for (const m of msgs) {
        const card = d.createElement("div");
        const isHist = m["kind"] === "history";
        card.className = isHist ? "usm-thread-msg history" : "usm-thread-msg";
        const top = d.createElement("div");
        top.style.display = "flex";
        top.style.justifyContent = "space-between";
        top.style.gap = "10px";
        top.style.marginBottom = "4px";
        top.style.fontSize = "0.78rem";
        const author = d.createElement("strong");
        author.textContent = String(m["authorName"] ?? m["authorId"] ?? "");
        const ts = d.createElement("span");
        ts.style.color = "var(--usm-muted)";
        ts.textContent = m["createdAt"] ? formatDateCh(String(m["createdAt"])) : "";
        top.appendChild(author);
        top.appendChild(ts);
        card.appendChild(top);

        const bodyP = d.createElement("p");
        bodyP.style.margin = "0";
        if (m["withdrawnAt"]) {
          bodyP.style.fontStyle = "italic";
          bodyP.style.color = "var(--usm-muted)";
          bodyP.textContent = `(${t("status.reverted")}) ${String(m["text"] ?? "")}`;
        } else {
          bodyP.textContent = String(m["text"] ?? "");
        }
        card.appendChild(bodyP);
        box.appendChild(card);
      }
      return box;
    }

    if (widget === "data-table") {
      // Unwrap structured multi-year objects like db4Progression.rows or periodOverview.services + fundingRatios
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const obj = val as JsonObj;
        if (Array.isArray(obj["rows"])) {
          return this.renderObjectArrayTable(obj["rows"] as readonly JsonObj[], ownerNode);
        }
        if (Array.isArray(obj["services"]) || Array.isArray(obj["fundingRatios"])) {
          const stack = d.createElement("div");
          stack.className = "usm-stack";
          if (Array.isArray(obj["services"])) {
            stack.appendChild(this.renderObjectArrayTable(obj["services"] as readonly JsonObj[], ownerNode));
          }
          if (Array.isArray(obj["fundingRatios"])) {
            stack.appendChild(
              this.renderObjectArrayTable(obj["fundingRatios"] as readonly JsonObj[], ownerNode)
            );
          }
          return stack;
        }
      }
      const rows = Array.isArray(val)
        ? val.filter((it): it is JsonObj => Boolean(it && typeof it === "object"))
        : [];
      return this.renderObjectArrayTable(rows, ownerNode);
    }

    return this.formatDisplayValue(fieldName, val, rowContext, undefined, true);
  }

  private renderObjectArrayTable(
    rows: readonly JsonObj[],
    ownerNode?: ProjectedSurfaceNode
  ): HTMLElement {
    const d = this.doc;
    const t = (k: string): string => humanizeKey(k, this.activeMessages);
    if (rows.length === 0) {
      const p = d.createElement("p");
      p.style.margin = "0";
      p.style.fontSize = "0.875rem";
      p.style.color = "var(--usm-muted)";
      p.textContent = t("common.emptyCollection");
      return p;
    }

    const hiddenCols = new Set(["reportId", "sourceRef", "returnBaseline", "checklist"]);
    const colSet = new Set<string>();
    for (const r of rows) {
      for (const k of Object.keys(r)) {
        if (!k.startsWith("_") && !hiddenCols.has(k) && colSet.size < 10) {
          colSet.add(k);
        }
      }
    }
    const cols = [...colSet];

    const wrap = d.createElement("div");
    wrap.className = "usm-table-wrap";
    const tbl = d.createElement("table");
    tbl.className = "usm-table";

    const thead = d.createElement("thead");
    const hr = d.createElement("tr");
    for (const c of cols) {
      const th = d.createElement("th");
      const sampleVal = rows.find((r) => r[c] !== undefined && r[c] !== null)?.[c];
      if (typeof sampleVal === "number") th.className = "num";
      if (c === "utilisation" || c === "status") th.className = "center";
      th.textContent =
        this.activeMessages && Object.hasOwn(this.activeMessages, `col.${c}`)
          ? this.activeMessages[`col.${c}`]!
          : t(c);
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    tbl.appendChild(thead);

    const tbody = d.createElement("tbody");
    for (const row of rows) {
      const tr = d.createElement("tr");
      const idField = ownerNode?.rowIdField ?? "id";
      const targetId = row[idField];
      if (ownerNode?.rowIntent && targetId !== undefined && targetId !== null && String(targetId) !== "") {
        tr.className = "clickable";
        tr.tabIndex = 0;
        const fire = (): void => {
          void this.opts.machine.dispatch({
            bindingId: ownerNode.rowIntent!,
            payload: { value: targetId }
          });
        };
        tr.addEventListener("click", fire);
        tr.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            fire();
          }
        });
      }

      for (const c of cols) {
        const td = d.createElement("td");
        const v = row[c];
        if (c === "status" && typeof v === "string") {
          td.className = "center";
          td.appendChild(this.renderStatusBadge(v));
        } else if (c === "utilisation" && typeof v === "number") {
          td.className = "center";
          td.appendChild(this.renderWidgetValue("progress-bar", c, v, row));
        } else if (
          (c === "ivFundingRatio" || c === "runningMean" || c === "maxForRemainingYears" || c === "cumulativeShare") &&
          typeof v === "number"
        ) {
          td.className = "num";
          if ((c === "ivFundingRatio" || c === "runningMean") && v > 0.8) {
            td.style.color = "#b91c1c";
            td.style.fontWeight = "600";
          }
          td.textContent = `${(v * 100).toFixed(1)} %`;
        } else if (typeof v === "number") {
          td.className = "num";
          if (v < 0) td.style.color = "#b91c1c";
          td.textContent = formatChfNumber(v, Number.isInteger(v) ? 0 : 2);
        } else if (c === "byYear" && v && typeof v === "object" && !Array.isArray(v)) {
          const pairs = Object.entries(v as JsonObj)
            .map(([yr, yv]) =>
              typeof yv === "number"
                ? `${yr}: ${yv <= 2 && yv >= 0 && !Number.isInteger(yv) ? `${(yv * 100).toFixed(1)} %` : formatChfNumber(yv, 0)}`
                : `${yr}: —`
            )
            .join(" · ");
          td.textContent = pairs || "—";
        } else if ((c === "date" || c === "time" || c === "disclosedAt" || c === "handedInAt") && typeof v === "string") {
          td.textContent = formatDateCh(v);
        } else if (
          typeof v === "string" &&
          this.activeMessages &&
          (Object.hasOwn(this.activeMessages, `value.${v}`) ||
            Object.hasOwn(this.activeMessages, `category.${v}`))
        ) {
          td.textContent =
            this.activeMessages[`value.${v}`] ?? this.activeMessages[`category.${v}`]!;
        } else {
          td.appendChild(this.formatDisplayValue(c, v, row, undefined, false, 1));
        }
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    return wrap;
  }

  private renderDocumentDownloadChip(docObj: JsonObj, sem: CompiledFieldSemantics, ownerModelId?: string): HTMLElement {
    const d = this.doc;
    const t = (k: string): string => humanizeKey(k, this.activeMessages);
    const blobId = String(docObj["blobId"] ?? "");
    const fname = String(docObj["filename"] ?? blobId ?? "Dokument");
    const worm = Boolean(docObj["wormLocked"]);
    const scanSt = String(docObj["scanStatus"] ?? "CLEAN");

    const card = d.createElement("div");
    card.className = "usm-doc-card";
    const info = d.createElement("span");
    info.textContent = `${fname}${worm ? " · WORM" : ""}`;
    card.appendChild(info);

    if (sem.downloadPort && this.opts.effects && blobId) {
      const btn = d.createElement("button");
      btn.type = "button";
      btn.className = "usm-btn";
      btn.disabled = scanSt !== "CLEAN";
      btn.textContent = `⬇ ${t("common.download")}`;
      btn.addEventListener("click", () => {
        const snapBundle = this.opts.store.getSnapshot().bundle;
        const mKey = ownerModelId ?? "";
        const ownerObj = (mKey ? (snapBundle[mKey] as JsonObj | undefined) : undefined) ?? {};
        const aggId = String(ownerObj["id"] ?? "");
        void this.opts.effects!.emit(
          sem.downloadPort!,
          {},
          {
            moduleId: "ui-doc",
            modelId: mKey || "doc",
            aggregateId: aggId || blobId,
            version: 0,
            principalSubject: "ui",
            timestamp: new Date().toISOString(),
            params: { ...(aggId ? { id: aggId } : {}), blobId }
          }
        );
      });
      card.appendChild(btn);
    }
    return card;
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
      if (expandComplex && sem.downloadPort && this.opts.effects) {
        const ownerId = String(rowContext["id"] ?? "");
        const card = this.renderDocumentDownloadChip(docObj, sem);
        if (ownerId) card.setAttribute("data-owner-id", ownerId);
        return card;
      }
      return d.createTextNode(
        `${String(docObj["filename"] ?? docObj["blobId"] ?? "Dokument")} [${String(docObj["scanStatus"] ?? "CLEAN")}]`
      );
    }
    if (sem?.kind === "documentList" && Array.isArray(val)) {
      if (expandComplex && sem.downloadPort && this.opts.effects && val.length > 0) {
        const list = d.createElement("div");
        list.className = "usm-doc-list";
        for (const item of val) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            list.appendChild(this.renderDocumentDownloadChip(item as JsonObj, sem));
          }
        }
        return list;
      }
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
      return this.renderStatusBadge(val);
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
