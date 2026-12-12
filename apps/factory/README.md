# Factory

A board service for an agent factory, built on the Nrvo kernel and host.

```bash
npm run dev -w @nrvo/factory-server      # API :8791 (applies migrations)
npm run worker -w @nrvo/factory-server   # background worker
```

Settings live in `.env.factory` at the repo root (see `.env.example`).
