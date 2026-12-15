// The Worker alone in one Vite build (`cf dev`, `cf build`): Cloudflare's plugin reads
// cloudflare.config.ts from this folder. There is no web app in this project, so no client build.
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [cloudflare()],
  server: { port: 5186 },
});
