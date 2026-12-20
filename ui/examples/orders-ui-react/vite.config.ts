import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  publicDir: resolve(__dirname, '../orders-ui/public'),
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: {
      '@portloom/client-core': resolve(__dirname, '../../packages/client-core/dist/index.js'),
      '@portloom/react/styles.css': resolve(
        __dirname,
        '../../packages/angular-bootstrap/src/bootstrap-portloom.css',
      ),
      '@portloom/react': resolve(__dirname, '../../packages/react/dist/index.js'),
    },
  },
  server: {
    port: 4201,
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
  },
});
