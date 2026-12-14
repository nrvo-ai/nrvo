// The Worker and its web app in one Vite build (Cloudflare's plugin reads cloudflare.config.ts
// from this folder); the SPA's entry is web/index.html. Wired into `build` in Task 10: until
// then `npm run build` builds the SPA alone with web/vite.config.ts.
import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
  environments: {
    client: { build: { sourcemap: true, rollupOptions: { input: 'web/index.html' } } },
  },
});
