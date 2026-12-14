import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API = process.env.FACTORY_API_URL ?? 'http://localhost:8791';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5184,
    proxy: {
      '/api': API,
      '/auth': API,
      '/oauth/register': API,
      '/oauth/authorize': API,
      '/oauth/token': API,
      '/oauth/revoke': API,
      '/.well-known': API,
      '/mcp': API,
      // GitHub's install redirect and webhook deliveries; the redirect lands back on /setup here.
      '/github': API,
      '/hooks': API,
    },
  },
  build: { outDir: 'dist', sourcemap: true },
});
