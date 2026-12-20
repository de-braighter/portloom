import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@portloom/client-core': resolve(__dirname, 'packages/client-core/dist/index.js'),
      '@portloom/ui-codegen': resolve(__dirname, 'packages/ui-codegen/dist/index.js'),
      '@portloom/angular': resolve(__dirname, 'packages/angular/dist/index.js'),
      '@portloom/angular-bootstrap': resolve(__dirname, 'packages/angular-bootstrap/dist/index.js'),
      '@portloom/react': resolve(__dirname, 'packages/react/dist/index.js'),
      '@portloom/ui-e2e': resolve(__dirname, 'packages/ui-e2e/dist/index.js'),
    },
  },
  test: {
    globals: true,
    include: [
      'packages/*/tests/**/*.test.ts',
      'packages/*/tests/**/*.test.tsx',
      'examples/*/tests/**/*.test.ts',
      'examples/*/tests/**/*.test.tsx',
      'site/tests/**/*.test.ts',
    ],
    environment: 'node',
    pool: 'forks',
    maxWorkers: 2,
    minWorkers: 1,
    testTimeout: 15000,
  },
});
