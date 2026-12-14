// The Worker and its web app in one Vite build: Cloudflare's plugin reads cloudflare.config.ts
// from this folder and builds the Worker; the SPA (index.html here, its code in web/src) becomes
// the Worker's static assets. `cf dev` serves both on one origin.
import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
  server: { port: 5184 },
  environments: { client: { build: { sourcemap: true } } },
});
