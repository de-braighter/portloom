import { makeEnvironmentProviders, type EnvironmentProviders } from '@angular/core';
import { WIDGET_KIT, type WidgetKit } from '@portloom/angular';
import {
  BsBadgeComponent,
  BsButtonComponent,
  BsContentComponent,
  BsDialogComponent,
  BsKpiComponent,
  BsNavComponent,
  BsShellComponent,
  BsToastComponent,
} from './widgets-core.js';
import {
  BsDetailComponent,
  BsFieldComponent,
  BsFlowBarComponent,
  BsListComponent,
  BsTableComponent,
} from './widgets-data.js';

export const BOOTSTRAP_WIDGET_KIT: WidgetKit = {
  shell: BsShellComponent,
  nav: BsNavComponent,
  content: BsContentComponent,
  table: BsTableComponent,
  list: BsListComponent,
  detail: BsDetailComponent,
  kpi: BsKpiComponent,
  field: BsFieldComponent,
  button: BsButtonComponent,
  flowBar: BsFlowBarComponent,
  dialog: BsDialogComponent,
  toast: BsToastComponent,
  badge: BsBadgeComponent,
};

export function provideBootstrapWidgetKit(): EnvironmentProviders {
  return makeEnvironmentProviders([{ provide: WIDGET_KIT, useValue: BOOTSTRAP_WIDGET_KIT }]);
}
