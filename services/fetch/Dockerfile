# services/fetch: the guarded document fetcher. Build from the repository root:
#   docker build -f services/fetch/Dockerfile -t nrvo-fetch .
#   docker run --rm -p 8790:8790 -e FETCH_SECRET=... nrvo-fetch
# It runs the TypeScript sources directly (Node type stripping).

FROM node:24-slim AS deps
WORKDIR /app
COPY . .
RUN npm ci --omit=dev --ignore-scripts -w @nrvo/fetch-service

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8790
COPY --from=deps /app/package.json ./package.json
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/kernel ./packages/kernel
COPY --from=deps /app/packages/documents ./packages/documents
COPY --from=deps /app/services/fetch ./services/fetch
USER node
EXPOSE 8790
CMD ["node", "services/fetch/src/main.ts"]
