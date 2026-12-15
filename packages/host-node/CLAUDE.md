# @nrvo/host-node — working notes for agents

The web host every app serves (AutoLogger, Study): human sign-in, session cookies, agent tokens,
the OAuth 2.1 authorization server for MCP clients, the MCP endpoint generated from the ops
registry, the RPC route, WebSocket routing, security headers and serving the built web app. An
app configures it once at startup and mounts its routes. Design: `docs/developers/platform-modules.md`
(module map); the agent-facing endpoints: `apps/autologger/docs/developers/mcp-server.md`.

## Layout

```
src/config.ts      configureHost(HostConfig): appName, publicUrl, sign-in options, newUserStatus,
                   onUserCreated, oauthScope, cookiePrefix; refuses DEV_LOGIN off localhost
src/auth.ts        authRoutes: Google sign-in and the dev login, DB-backed session cookies,
                   /auth/logout; the first account and SUPERADMIN_EMAILS become active superadmins
src/tokens.ts      personal access tokens (alp_), OAuth access/refresh tokens (alo_/alr_),
                   grants; only SHA-256 hashes are stored; refresh rotation and reuse revocation
src/oauth-core.ts  pure OAuth helpers (PKCE, redirect rules, TTLs) — no DB, no env
src/oauth.ts       oauthRoutes: discovery metadata, dynamic client registration, /oauth/authorize,
                   /oauth/token, /oauth/revoke and the /api/oauth/* JSON API the app's consent
                   screen uses
src/mcpConfig.ts   configureMcp(McpConfig): server name, title, version, instructions, prompts,
                   opInputs, which ops are destructive
src/mcp.ts         mcpRoutes: stateless Streamable HTTP at POST /mcp; one tool per op on the
                   'mcp' surface (name with . → _), descriptions and JSON Schemas from the op
src/coerce.ts      coerce string values by a tool's schema for clients with a stale tool list,
                   plus the "reconnect to refresh tools" hint (MCP only; RPC stays strict)
src/rpc.ts         mountRpc: POST /api/rpc/:op; resolveActor from the cookie or a bearer token
src/web.ts         securityHeaders, serveWebApp (assets, static files, index.html fallback)
src/ws.ts          @nrvo/host-node/ws: registerWs by path prefix, an upgrade guard, heartbeat
```

## Rules

- **Knows no app and no module.** It imports only `@nrvo/kernel-pg` and libraries; Biome
  forbids `@autologger/contract`, `@autologger/server`, `@autologger/web`, Study's packages and
  every module. Anything app-specific comes in through `configureHost` / `configureMcp` or a
  callback (`onUserCreated`), never an import. A name users see (OAuth metadata, sign-in errors,
  MCP hints) comes from `appName` or the MCP `title`, never a literal "AutoLogger".
- **Cookie names never change for a running app.** They are `cookiePrefix` + a fixed suffix
  (`al_session` for AutoLogger, `study_session` for Study); renaming signs everyone out, and two
  apps on one host name (localhost) must use different prefixes.
- **Tokens:** store only hashes; a token value is shown once, at creation. Keep the prefixes —
  agents and docs recognise them.
- **OAuth changes are security changes**: PKCE S256 only, public clients only, redirect URIs that are
  https, http on a loopback host (any port) or a private-use scheme, matched exactly, refresh rotation with reuse revoking the grant. Change
  `oauth-core.ts` with its tests, and ask for a review.
- `./ws` stays a separate entry so apps without sockets don't load `ws`.
- Erasable TypeScript only (Node type stripping); relative imports end in `.ts`.
- Postgres: the host reads and writes kernel tables (users, sessions, tokens, grants, OAuth
  clients) through the kernel's db handle. Locks on them must not use `FOR UPDATE OF <table>`
  (Drizzle schema-qualifies it and Postgres rejects that); lock a single-table query instead.

## Testing

- `npm test -w @nrvo/host-node`: the pure parts — OAuth helpers, cookie names and the DEV_LOGIN
  guard, stale-tool coercion, web serving against a temporary dist folder, WebSocket routing on a
  real socket. No database.
- The database-backed flows run in the apps' suites: Study's OAuth connector test (consent,
  token, MCP call, refresh rotation and reuse — `apps/study/server/src/study.test.ts`),
  AutoLogger's MCP and capabilities tests (`apps/autologger/server/src/test/mcp.test.ts`,
  `capabilities.test.ts`), and `apps/autologger/server/scripts/mcp-smoke.ts` against a dev server.
- A change here ships to every app: run both apps' server suites and the smoke script.
