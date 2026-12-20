import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@portloom/client-core': resolve(__dirname, '../packages/client-core/dist/index.js'),
      '@portloom/angular': resolve(__dirname, '../packages/angular/dist/index.js'),
      '@portloom/angular-bootstrap/styles.css': resolve(
        __dirname,
        '../packages/angular-bootstrap/src/bootstrap-portloom.css',
      ),
      '@portloom/angular-bootstrap': resolve(
        __dirname,
        '../packages/angular-bootstrap/dist/index.js',
      ),
    },
  },
  server: {
    port: 4300,
  },
  preview: {
    port: 4300,
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
  },
});
