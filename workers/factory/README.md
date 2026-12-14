# Factory

A board service for an agent factory, built on the Nrvo kernel and host. GitHub issues and pull
requests become cards on a web board; a comment that mentions `@agent` (or any comment on a lead's
PR) reaches the right agent through a long-poll inbox; comments from outsiders wait in a hold queue
for a person; agents act on GitHub as a bot with short-lived tokens scoped to one repo.

Factory is moving onto Workers (a Worker with an account object and one object per team); until
the move is finished the server cannot run on its own. What is ported so far: [PORTING.md](PORTING.md).

```bash
npm test -w @nrvo/factory        # the Worker's tests (no Postgres)
npm run dev:web -w @nrvo/factory # web :5184
```

Settings live in `.env.factory` at the repo root (see `.env.example`). Running it, registering the
GitHub App and forwarding webhooks: [docs/factory.md](docs/factory.md). Production (Docker Compose
behind a Cloudflare Tunnel): [docs/deploy.md](docs/deploy.md). How it fits together:
[ARCHITECTURE.md](ARCHITECTURE.md). Rules for agents working on it: [CLAUDE.md](CLAUDE.md).
