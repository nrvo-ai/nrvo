# Factory's image: the API (with MCP and the web app) and, with `node src/worker.ts`, the worker.
# Build from the repository root: docker build -f workers/factory/Dockerfile -t nrvo-factory .
# The server runs TypeScript directly on Node's built-in type stripping; only the web app is built.
# Multi-arch: every runtime dependency is plain JavaScript (linux/amd64 and linux/arm64 both work).

FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/kernel-pg/package.json packages/kernel-pg/
COPY packages/ui/package.json packages/ui/
COPY packages/host-node/package.json packages/host-node/
COPY workers/factory/package.json workers/factory/
COPY workers/factory/web/package.json workers/factory/web/
RUN npm ci --no-audit --no-fund

FROM deps AS web
COPY packages/kernel-pg packages/kernel-pg
COPY packages/host-node packages/host-node
COPY packages/ui packages/ui
COPY workers/factory workers/factory
COPY workers/factory/web workers/factory/web
RUN npm run build -w @nrvo/factory

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production FACTORY_WEB_DIST=/app/workers/factory/web/dist FACTORY_PORT=8791
COPY --from=deps /app/node_modules node_modules
COPY package.json tsconfig.base.json ./
COPY packages/kernel-pg packages/kernel-pg
COPY packages/host-node packages/host-node
COPY workers/factory workers/factory
COPY --from=web /app/workers/factory/web/dist workers/factory/web/dist
USER node
EXPOSE 8791
WORKDIR /app/workers/factory
CMD ["node", "src/main.ts"]
