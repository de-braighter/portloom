import { InjectionToken, type Signal } from '@angular/core';
import type { FlowUxHint, Reaction, WorkspacePageMeta } from '@portloom/client-core';

export interface PlPageHost {
  readonly pageKey: Signal<string>;
  readonly pageContext: Signal<Record<string, unknown>>;
  readonly currentState: Signal<string | undefined>;
  readonly workspaceMeta: Signal<WorkspacePageMeta | undefined>;
  readonly flowUx: Signal<Record<string, FlowUxHint>>;
  readonly loading: Signal<boolean>;
  readonly error: Signal<string | undefined>;
  readonly returnUrl: Signal<string | undefined>;
  readonly refreshTick?: Signal<number>;
  runReaction(reaction: Reaction | undefined, responseData: unknown): Promise<void>;
  setState(stateName: string): void;
  openDialog(dialogKey: string): void;
  closeDialog(): void;
  refreshData(): void;
  navigate(route: string): void;
}

export const PL_PAGE_HOST = new InjectionToken<PlPageHost>('PL_PAGE_HOST');
