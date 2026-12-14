// @nrvo/host-node: the web host every variant app serves — human sign-in (Google, dev login),
// session cookies, personal access tokens, the OAuth 2.1 authorization server for agents, the
// MCP endpoint generated from the ops registry, the RPC route, security headers and serving the
// built web app. A variant configures it once (configureHost, configureMcp) and mounts the routes.
// WebSocket routing is a separate entry, @nrvo/host-node/ws, so variants without sockets don't
// load it.

export * from './auth.ts';
export * from './config.ts';
export * from './github.ts';
export * from './mcp.ts';
export * from './mcpConfig.ts';
export * from './oauth.ts';
export * from './oauth-core.ts';
export * from './rpc.ts';
export * from './tokens.ts';
export * from './web.ts';
