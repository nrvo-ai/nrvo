# apps/factory — working notes for agents

Factory is the third app on Nrvo (the kernel and modules in `packages/`): a board service for an
agent factory. Design: `docs/superpowers/specs/2026-12-12-factory-board-service-design.md`.

## Layout

```
server/   @nrvo/factory-server — API, worker, migrations (Node type stripping)
  src/kernel.ts    Register/Names augmentation, configureKernel, job kinds
  src/schema.ts    Factory's tables, Postgres schema `factory`
  src/contract.ts  op inputs/outputs (web-safe)
  src/ops/         Factory's ops; index.ts registers all
  drizzle/         Factory's own migration set (kernel + factory)
web/      @nrvo/factory-web — Vite + React on @nrvo/ui: the board, the hold queue, setup
  src/api.ts       typed rpc, query keys, hooks; no socket: live screens poll (LIVE, 5 s)
  src/shell.tsx    top bar, team switcher (the chosen team is remembered), useTeam
  src/screens/     Board, Held, Setup
```

Ports: API 8791, web 5184. Env: `.env.factory`, variables prefixed `FACTORY_`. Never import
another app.
