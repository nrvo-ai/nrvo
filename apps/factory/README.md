# Factory

A board service for an agent factory, built on the Nrvo kernel and host. GitHub issues and pull
requests become cards on a web board; a comment that mentions `@agent` (or any comment on a lead's
PR) reaches the right agent through a long-poll inbox; Factory drops text from
anyone but owners, members and collaborators; and it works only on protected repositories, where
agents act on GitHub as a bot with short-lived tokens scoped to one repo.

```bash
docker compose -f compose.factory.yaml up -d     # Postgres :54349
npm run dev -w @nrvo/factory-server              # API :8791 (applies migrations)
npm run dev:worker -w @nrvo/factory-server       # GitHub deliveries
npm run dev -w @nrvo/factory-web                 # web :5184
```

Settings live in `.env.factory` at the repo root (see `.env.example`). Running it, registering the
GitHub App and forwarding webhooks: [docs/factory.md](docs/factory.md). Production (Docker Compose
behind a Cloudflare Tunnel): [docs/deploy.md](docs/deploy.md). How it fits together:
[ARCHITECTURE.md](ARCHITECTURE.md). Rules for agents working on it: [CLAUDE.md](CLAUDE.md).
