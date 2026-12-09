import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: here('.'),
  resolve: {
    alias: [{ find: /^wxt\/browser$/, replacement: here('./wxt-browser-stub.ts') }],
  },
  server: {
    port: 5180,
    strictPort: true,
  },
});
