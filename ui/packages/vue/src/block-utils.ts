import type { FieldHint } from '@portloom/client-core';

export function formatShortcutDisplay(shortcut: string | undefined): string | undefined {
  if (!shortcut) {
    return undefined;
  }
  const isMac = /Mac|iPhone|iPad/i.test(globalThis.navigator?.platform ?? '');
  return shortcut
    .split('+')
    .map((part) => (part === 'Mod' ? (isMac ? '⌘' : 'Ctrl') : part))
    .join(' ');
}

export function matchesShortcutEvent(shortcut: string, event: KeyboardEvent): boolean {
  const parts = shortcut.split('+');
  const key = parts[parts.length - 1];
  if (!key) {
    return false;
  }
  const mods = new Set(parts.slice(0, -1));
  const wantMod = mods.has('Mod');
  const wantCtrl = mods.has('Ctrl');
  const wantAlt = mods.has('Alt');
  const wantShift = mods.has('Shift');

  const modPressed = event.ctrlKey || event.metaKey;
  if (wantMod && !modPressed) return false;
  if (wantCtrl && !event.ctrlKey) return false;
  if (!wantMod && !wantCtrl && modPressed) return false;
  if (wantAlt !== event.altKey) return false;
  if (wantShift !== event.shiftKey) return false;

  const target = event.target as HTMLElement | null;
  const isInput =
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable);
  if (isInput && !wantMod && !wantCtrl && !wantAlt) {
    return false;
  }

  return event.key.toLowerCase() === key.toLowerCase();
}

export function deriveBlockedFlowsPath(allowedPath: string): string {
  if (allowedPath.endsWith('._allowedFlows')) {
    return `${allowedPath.slice(0, -'._allowedFlows'.length)}._blockedFlows`;
  }
  if (allowedPath.endsWith('.allowedFlows')) {
    return `${allowedPath.slice(0, -'.allowedFlows'.length)}._blockedFlows`;
  }
  return '$self._blockedFlows';
}

export function formatDisplayValue(
  raw: unknown,
  hint: FieldHint,
  record: Record<string, unknown>,
  lookupLabels: Record<string, Record<string, string>>,
  schemaName: string | undefined,
  fieldName: string,
): string {
  if (raw === undefined || raw === null || raw === '') {
    return '—';
  }
  if (hint.widget === 'currency' && hint.currencyField) {
    const currency = record[hint.currencyField] ? String(record[hint.currencyField]) : '';
    return currency ? `${String(raw)} ${currency}` : String(raw);
  }
  if (hint.widget === 'lookup' && hint.lookup) {
    const mapKey = `${schemaName ?? ''}:${fieldName}`;
    const resolved = lookupLabels[mapKey]?.[String(raw)];
    if (resolved) {
      return resolved;
    }
  }
  if (typeof raw === 'boolean') {
    return raw ? 'Yes' : 'No';
  }
  if (Array.isArray(raw)) {
    return `${raw.length} item${raw.length === 1 ? '' : 's'}`;
  }
  return String(raw);
}
