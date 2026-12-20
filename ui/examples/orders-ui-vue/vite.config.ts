import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  publicDir: resolve(__dirname, '../orders-ui/public'),
  resolve: {
    alias: {
      '@portloom/client-core': resolve(__dirname, '../../packages/client-core/dist/index.js'),
      '@portloom/vue/styles.css': resolve(
        __dirname,
        '../../packages/angular-bootstrap/src/bootstrap-portloom.css',
      ),
      '@portloom/vue': resolve(__dirname, '../../packages/vue/dist/index.js'),
    },
  },
  server: {
    port: 4202,
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
  },
});
