import type { Routes } from '@angular/router';
import type { CompiledUiManifest } from '@portloom/client-core';
import { PlPageComponent } from './components/pl-page.component.js';
import { portloomPageGuard } from './runtime.js';

function toAngularRoutePath(route: string): string {
  return route.replace(/^\/+/, '');
}

/**
 * Generates Angular Router configuration directly from a desugared `CompiledUiManifest`.
 */
export function buildPortloomRoutes(manifest: CompiledUiManifest): Routes {
  const routes: Routes = [];

  if (manifest.defaultRoute && manifest.defaultRoute !== '/') {
    routes.push({
      path: '',
      pathMatch: 'full',
      redirectTo: toAngularRoutePath(manifest.defaultRoute),
    });
  }

  for (const [pageKey, page] of Object.entries(manifest.pages)) {
    routes.push({
      path: toAngularRoutePath(page.route),
      component: PlPageComponent,
      canActivate: [portloomPageGuard],
      data: { portloomPageKey: pageKey },
    });
  }

  routes.push({
    path: '**',
    redirectTo: toAngularRoutePath(manifest.defaultRoute || '/'),
  });

  return routes;
}
