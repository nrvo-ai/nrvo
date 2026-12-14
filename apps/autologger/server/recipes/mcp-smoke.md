# Smoke-test the MCP surface on a running stack

Read this when you add or change an MCP-exposed op, a tool is missing from the list, or agent
sign-in (personal access token or OAuth) misbehaves. Tools come from ops with `'mcp'` in
`surfaces`: name `domain.verb` → tool `domain_verb`, description = the op description, input
schema = the op's Zod input as JSON Schema, annotations: `read` ops get `readOnlyHint`, writes
matching the `destructive` pattern in `apps/autologger/server/src/mcp/server.ts` get
`destructiveHint`. The endpoint is `packages/host-node/src/mcp.ts`.

Needs a running stack with the dev login. Use your worktree's own stack (`nrvo-dev:stack`, `up`
inside the worktree) and its API URL from the `--json` result (`urls.autologger.api`, a port in
20000-20999), never the user's :5173 or :18081. Below, `B` is that URL; the scripts default to
`:18081`, which is the user's stack, so always pass `B` to them.

## Get a token

```bash
B=<urls.autologger.api>; J=$(mktemp)
curl -s -c $J -H 'content-type: application/json' -X POST $B/auth/dev-login -d '{"email":"fixture-owner@example.com"}'
curl -s -b $J -H 'content-type: application/json' -X POST $B/api/rpc/tokens.createPat -d '{"name":"mcp-smoke","expiresInDays":1}'
```

The answer holds `token` (`alp_…`) and `apiToken.id` (to revoke it). Don't print the token in your
report.

## Inspect

```bash
T=alp_...
H=(-H "Authorization: Bearer $T" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream')
curl -s "${H[@]}" -X POST $B/mcp -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
curl -s "${H[@]}" -X POST $B/mcp -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"sessions_list","arguments":{}}}'
```

Review each changed tool as an agent would:

- Does the description say enough to call it without reading code: units (`atSec` seconds vs
  timecode), where ids come from (which list or get tool), side effects, undo, limits and paging?
- Are optional fields and defaults obvious from the schema? Is `compact` explained on bulk writes?
- Call it with a good input and a bad one: is the result small enough for an agent, and does the
  error read as a clear `code: message`?
- Does the same op over RPC (`POST $B/api/rpc/<op>` with the bearer token) answer the same? A
  bearer caller always gets the MCP surface.

## Full flow

From `apps/autologger/server` (`mcp-smoke.ts` logs in as `owner@example.com` and creates a team, show and session it leaves behind: fine on a worktree stack, which `stack down` drops):

```bash
node scripts/mcp-smoke.ts $B           # PAT + OAuth: register → authorize → consent → token → refresh → revoke
node scripts/mcp-sdk-client.ts $B $T   # official SDK client: tools and prompts
```

## In Claude Code

`claude mcp add --transport http autologger-smoke $B/mcp --header "Authorization: Bearer $T"` adds
the stack to a session. The tool list is cached per connection: after changing an op, reconnect it
in `/mcp` before testing. Remove it afterwards: `claude mcp remove autologger-smoke`.

## Clean up

Revoke the token: `curl -s -b $J -H 'content-type: application/json' -X POST $B/api/rpc/tokens.revoke -d '{"tokenId":"<apiToken.id>"}'`,
then `rm $J`. Report what you checked, each problem with the op name and its fix, and that the
token is revoked.
