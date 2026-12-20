import { useMemo } from 'react';
import { PlPage, PortloomProvider } from '@portloom/react';
import { createOrdersReactRuntime } from './app-config.js';

export function App() {
  const runtime = useMemo(() => createOrdersReactRuntime(), []);

  return (
    <PortloomProvider
      client={runtime.client}
      i18n={runtime.i18n}
      brandLabel={runtime.brandLabel}
      contentLoader={runtime.contentLoader}
      customHooks={runtime.customHooks}
    >
      <PlPage />
    </PortloomProvider>
  );
}
