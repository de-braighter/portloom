import type { WidgetKit } from '../widget-kit.js';
import {
  BsBadge,
  BsButton,
  BsContent,
  BsDialog,
  BsKpi,
  BsNav,
  BsShell,
  BsToast,
} from './widgets-core.js';
import {
  BsCards,
  BsDetail,
  BsField,
  BsFlowBar,
  BsList,
  BsTable,
} from './widgets-data.js';

export * from './tone.js';
export * from './markdown.js';
export * from './widgets-core.js';
export * from './widgets-data.js';

export const bootstrapWidgetKit: WidgetKit = {
  shell: BsShell,
  nav: BsNav,
  content: BsContent,
  table: BsTable,
  list: BsList,
  cards: BsCards,
  detail: BsDetail,
  kpi: BsKpi,
  field: BsField,
  button: BsButton,
  flowBar: BsFlowBar,
  dialog: BsDialog,
  toast: BsToast,
  badge: BsBadge,
};
