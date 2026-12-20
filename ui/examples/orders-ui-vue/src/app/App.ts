import { defineComponent, h } from 'vue';
import { PlPage, PortloomProvider } from '@portloom/vue';
import { createOrdersVueRuntime } from './app-config.js';

export const App = defineComponent({
  name: 'App',
  setup() {
    const runtime = createOrdersVueRuntime();

    return () =>
      h(
        PortloomProvider,
        {
          client: runtime.client,
          i18n: runtime.i18n,
          brandLabel: runtime.brandLabel,
          contentLoader: runtime.contentLoader,
          customHooks: runtime.customHooks,
        },
        { default: () => h(PlPage) },
      );
  },
});
