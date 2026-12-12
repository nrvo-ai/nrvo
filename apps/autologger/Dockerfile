# One image for both the app (API + WebSockets + MCP + SPA) and the worker.
# The server runs TypeScript directly on Node's built-in type stripping; only the web app is built.

FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/kernel/package.json packages/kernel/
COPY packages/knowledge/package.json packages/knowledge/
COPY packages/transcripts/package.json packages/transcripts/
COPY packages/media/package.json packages/media/
COPY packages/documents/package.json packages/documents/
COPY packages/ui/package.json packages/ui/
COPY packages/host/package.json packages/host/
COPY apps/autologger/server/package.json apps/autologger/server/
COPY apps/autologger/web/package.json apps/autologger/web/
COPY apps/autologger/contract/package.json apps/autologger/contract/
COPY apps/autologger/companion/package.json apps/autologger/companion/
COPY apps/autologger/importer/package.json apps/autologger/importer/
COPY apps/factory/server/package.json apps/factory/server/
COPY apps/factory/web/package.json apps/factory/web/
RUN npm ci --no-audit --no-fund

FROM deps AS web
COPY packages/kernel packages/kernel
COPY packages/knowledge packages/knowledge
COPY packages/transcripts packages/transcripts
COPY packages/media packages/media
COPY packages/ui packages/ui
COPY apps/autologger/contract apps/autologger/contract
COPY apps/autologger/web apps/autologger/web
# The documentation pages at /docs are built into the web app from AutoLogger's docs
# (apps/autologger/docs) and the repository's shared developer docs (docs/).
COPY apps/autologger/docs apps/autologger/docs
COPY docs docs
RUN npm run build -w @autologger/web

# Node plus the worker's system tools: ffmpeg + yt-dlp for YouTube import.
# Also the base of the dev worker in compose.dev.yaml, which mounts the source instead of copying it.
FROM node:24-slim AS tools
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl python3 \
  && curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
  && chmod +x /usr/local/bin/yt-dlp \
  && apt-get purge -y curl && rm -rf /var/lib/apt/lists/*

FROM tools AS runtime
WORKDIR /app
ENV NODE_ENV=production WEB_DIST=/app/apps/autologger/web/dist PORT=8080
COPY --from=deps /app/node_modules node_modules
COPY package.json tsconfig.base.json ./
COPY packages/kernel packages/kernel
COPY packages/knowledge packages/knowledge
COPY packages/transcripts packages/transcripts
COPY packages/media packages/media
COPY packages/documents packages/documents
COPY packages/host packages/host
COPY apps/autologger/contract apps/autologger/contract
COPY apps/autologger/server apps/autologger/server
# The local import helper, served at /api/importer/autologger-import.mjs (apps/autologger/docs/developers/import-helper.md).
COPY apps/autologger/importer/autologger-import.mjs apps/autologger/importer/
COPY --from=web /app/apps/autologger/web/dist apps/autologger/web/dist
USER node
EXPOSE 8080
WORKDIR /app/apps/autologger/server
CMD ["node", "src/main.ts"]

# Factory (apps/factory), dev only: `docker build --target factory -f apps/autologger/Dockerfile .`
# builds its web app and runs its API (CMD) or worker (`node src/worker.ts`). No production compose
# ships with it yet.
FROM deps AS factory-web
COPY packages/kernel packages/kernel
COPY packages/ui packages/ui
COPY apps/factory/server apps/factory/server
COPY apps/factory/web apps/factory/web
RUN npm run build -w @nrvo/factory-web

FROM node:24-slim AS factory
WORKDIR /app
ENV NODE_ENV=production FACTORY_WEB_DIST=/app/apps/factory/web/dist FACTORY_PORT=8791
COPY --from=deps /app/node_modules node_modules
COPY package.json tsconfig.base.json ./
COPY packages/kernel packages/kernel
COPY packages/host packages/host
COPY apps/factory/server apps/factory/server
COPY --from=factory-web /app/apps/factory/web/dist apps/factory/web/dist
USER node
EXPOSE 8791
WORKDIR /app/apps/factory/server
CMD ["node", "src/main.ts"]
