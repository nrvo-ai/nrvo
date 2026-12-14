// The MCP server: stateless Streamable HTTP at POST /mcp, in the Worker. Tools are generated from
// the ops registry (every op exposed on the 'mcp' surface), so adding an op adds a tool; a tool
// call goes through the router to the op's home object (routeOp).

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  type Actor,
  hasCompactOption,
  listOps,
  type OpName,
  opInputAliases,
  toRpcError,
} from '@nrvo/kernel';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import type { Analytics } from './analytics.ts';
import {
  coerceArguments,
  looksLikeStaleToolList,
  staleToolListHint,
  toolListVersion,
} from './coerce.ts';
import type { HostConfig } from './config.ts';
import { mcpConfig } from './mcpConfig.ts';
import { resourceMetadataUrl } from './oauth.ts';
import { accountStub, type RouterEnv, routeOp } from './router.ts';
import { bearerFrom } from './rpc.ts';

/** `events.create` → `events_create`. */
export const toolName = (op: string) => op.replace(/\./g, '_');

type ToolCache = {
  tools: Tool[];
  /** Hash of the tool names, descriptions and input schemas (see toolListVersion). */
  version: string;
  byTool: Map<string, OpName>;
  schemas: Map<string, Record<string, unknown>>;
};
let toolCache: ToolCache | null = null;

/**
 * Sub-schemas that appear many times in one tool's input (dashboards_save repeats the query union,
 * data rows and value format in every widget type). They are emitted once under `$defs` and
 * referenced by name, which halves that tool's schema; a def used only once is inlined again.
 */
let sharedDefsRegistry: ReturnType<typeof z.registry<{ id: string }>> | null = null;
function sharedDefs() {
  if (!sharedDefsRegistry) {
    sharedDefsRegistry = z.registry<{ id: string }>();
    for (const [schema, id] of mcpConfig().sharedDefs ?? []) sharedDefsRegistry.add(schema, { id });
  }
  return sharedDefsRegistry;
}

type Json = Record<string, unknown>;

/** Replace `$ref`s to defs referenced only once by the def itself, and drop those defs. */
function inlineSingleUseDefs(json: Json): Json {
  const defs = json.$defs as Record<string, Json> | undefined;
  if (!defs) return json;
  const refs = new Map<string, number>();
  const count = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(count);
    else if (v && typeof v === 'object') {
      const r = (v as Json).$ref;
      if (typeof r === 'string') refs.set(r, (refs.get(r) ?? 0) + 1);
      Object.values(v).forEach(count);
    }
  };
  count(json);
  const inline = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(inline);
    if (!v || typeof v !== 'object') return v;
    const r = (v as Json).$ref;
    if (typeof r === 'string' && refs.get(r) === 1) {
      const def = defs[r.slice('#/$defs/'.length)];
      if (def) return inline(def);
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inline(x)]));
  };
  const { $defs: _, ...rest } = json;
  const out = inline(rest) as Json;
  const kept = Object.entries(defs).filter(([k]) => (refs.get(`#/$defs/${k}`) ?? 0) > 1);
  if (kept.length) out.$defs = Object.fromEntries(kept.map(([k, d]) => [k, inline(d)]));
  return out;
}

/**
 * List each field alias the op accepts (KernelConfig.inputAliases) just before its field, with
 * the field's schema. A required field stops being required (either name will do): tool input
 * schemas can't say "one of" at the top level.
 */
function withAliases(op: OpName, json: Json): void {
  const pairs = opInputAliases(op);
  const props = json.properties as Record<string, Json> | undefined;
  if (!pairs.length || !props) return;
  let required = json.required as string[] | undefined;
  const out: Record<string, Json> = {};
  for (const [key, schema] of Object.entries(props)) {
    for (const [alias, field] of pairs) {
      if (field !== key) continue;
      const must = required?.includes(field);
      const note = `Same as ${field}: pass one of them${must ? ' (one is required)' : ''}.`;
      out[alias] = {
        ...schema,
        description: schema.description ? `${schema.description} ${note}` : note,
      };
      if (must) required = required!.filter((r) => r !== field);
    }
    out[key] = schema;
  }
  json.properties = out;
  if (required) json.required = required;
  if (required && !required.length) delete json.required;
}

function inputSchema(op: OpName): Tool['inputSchema'] {
  const schema = mcpConfig().opInputs[op] as z.ZodType;
  const json = inlineSingleUseDefs(
    z.toJSONSchema(schema, {
      io: 'input',
      unrepresentable: 'any',
      metadata: sharedDefs(),
      // Entity ids are opaque strings copied from other results; their length limits (still
      // validated by the op) are noise in every tool's schema.
      override: ({ zodSchema, jsonSchema }) => {
        const entityId = mcpConfig().entityId;
        if (!entityId || (zodSchema as unknown) !== entityId) return;
        delete jsonSchema.minLength;
        delete jsonSchema.maxLength;
      },
    }) as Json,
  );
  delete json.$schema;
  if (json.type !== 'object') return { type: 'object', properties: {} };
  withAliases(op, json);
  // MCP callers get compact results by default (see executeOp).
  const compact = (json.properties as Record<string, Json> | undefined)?.compact;
  if (compact && hasCompactOption(op)) compact.default = true;
  return json as Tool['inputSchema'];
}

export function mcpTools(): ToolCache {
  if (toolCache) return toolCache;
  const byTool = new Map<string, OpName>();
  const schemas = new Map<string, Record<string, unknown>>();
  const tools: Tool[] = listOps('mcp').map((op) => {
    const name = toolName(op.name);
    byTool.set(name, op.name);
    const schema = inputSchema(op.name);
    schemas.set(name, schema);
    return {
      name,
      title: op.name,
      description: op.description,
      inputSchema: schema,
      annotations:
        op.kind === 'read'
          ? { readOnlyHint: true, openWorldHint: false }
          : {
              readOnlyHint: false,
              destructiveHint: mcpConfig().destructive.test(op.name),
              openWorldHint: false,
            },
    };
  });
  toolCache = { tools, version: toolListVersion(tools), byTool, schemas };
  return toolCache;
}

/** What transcript_text says instead of an empty page, so agents know whether to wait. */
function emptyTranscriptText(counts: { totalSegments?: number; transcriptStatus?: string }) {
  if (counts.totalSegments)
    return '(no segments start in this range; see totalSegments and durationSec)';
  switch (counts.transcriptStatus) {
    case 'done':
      return '(transcript is empty: no speech detected)';
    case 'failed':
      return '(no transcript: transcription failed; jobs_list shows the error, media_retranscribe retries)';
    case 'partial':
      return '(no speech in the audio transcribed so far; some audio is still being transcribed or failed)';
    case 'pending':
      return '(no transcript yet: transcription is queued or running; wait with jobs_list)';
    default:
      return '(no transcript yet: the session has no audio to transcribe)';
  }
}

function resultContent(op: OpName, data: unknown): CallToolResult {
  // The transcript is meant to be read as text; everything else is JSON.
  if (
    (op as string) === 'transcript.text' &&
    data &&
    typeof (data as { text?: unknown }).text === 'string'
  ) {
    const { text, ...counts } = data as {
      text: string;
      totalSegments?: number;
      transcriptStatus?: string;
    };
    return {
      content: [
        { type: 'text', text: text || emptyTranscriptText(counts) },
        { type: 'text', text: JSON.stringify(counts) },
      ],
    };
  }
  return { content: [{ type: 'text', text: JSON.stringify(data ?? null) }] };
}

/** serverInfo.version: the app version with the tool-list version as semver build metadata. */
export const mcpServerVersion = () => `${mcpConfig().version}+tools.${mcpTools().version}`;

/** The instructions plus a line naming the tool-list version this connection got. */
export const mcpInstructions = () =>
  `${mcpConfig().instructions}\n\nTool list version: ${mcpTools().version}. A tool error naming a different version means the server's tools changed after you connected; reconnect the ${mcpConfig().title} MCP server to refresh them.`;

/** An MCP server for one request by `actor`; tool calls run through the router on `env`. */
export function createMcpServer(env: RouterEnv, actor: Actor, analytics?: Analytics): Server {
  const server = new Server(
    { name: mcpConfig().name, title: mcpConfig().title, version: mcpServerVersion() },
    { capabilities: { tools: {}, prompts: {} }, instructions: mcpInstructions() },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcpTools().tools }));

  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const op = mcpTools().byTool.get(req.params.name);
    if (!op)
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool ${req.params.name}.` }],
      };
    // Clients with a tool list from before an option existed send its value as a string.
    const args = coerceArguments(
      mcpTools().schemas.get(req.params.name) ?? {},
      req.params.arguments ?? {},
    );
    try {
      // No abort signal: it cannot cross a Durable Object call (long-polls end at their deadline).
      const data = await routeOp(env, op, args, actor, 'mcp', analytics);
      return resultContent(op, data);
    } catch (e) {
      const err = toRpcError(e);
      const issues = err.issues?.length
        ? `\n${err.issues.map((i) => `- ${i.path || '(input)'}: ${i.message}`).join('\n')}`
        : '';
      const hint =
        e instanceof z.ZodError && looksLikeStaleToolList(e.issues, args)
          ? `\n${staleToolListHint(mcpTools().version, mcpConfig().title)}`
          : '';
      return {
        isError: true,
        content: [{ type: 'text', text: `${err.code}: ${err.message}${issues}${hint}` }],
      };
    }
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: mcpConfig().prompts.map(({ name, title, description, arguments: args }) => ({
      name,
      title,
      description,
      arguments: args,
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const p = mcpConfig().prompts.find((x) => x.name === req.params.name);
    if (!p) throw new Error(`Unknown prompt ${req.params.name}`);
    const args = req.params.arguments ?? {};
    for (const a of p.arguments)
      if (a.required && !args[a.name]) throw new Error(`Missing argument ${a.name}`);
    return {
      description: p.description,
      messages: [{ role: 'user', content: { type: 'text', text: p.render(args) } }],
    };
  });

  return server;
}

/** POST /mcp (and 405 for GET / DELETE), mounted by createWorkerApp. */
export function mcpRoutes(
  env: RouterEnv,
  config: Pick<HostConfig, 'publicUrl'>,
): Hono<{ Variables: { analytics?: Analytics } }> {
  const mcpRoutes = new Hono<{ Variables: { analytics?: Analytics } }>();

  mcpRoutes.use(
    '/mcp',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'Mcp-Session-Id',
        'MCP-Protocol-Version',
        'Last-Event-ID',
      ],
      exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id', 'MCP-Protocol-Version'],
      maxAge: 86400,
    }),
  );

  mcpRoutes.post('/mcp', async (c) => {
    const token = bearerFrom(c.req.header('authorization'));
    // Bearer tokens only: a browser's session cookie must not reach the MCP surface.
    const actor = token
      ? await accountStub(env.ACCOUNT).resolveActor([['authorization', `Bearer ${token}`]])
      : null;
    if (!actor) {
      const params = [`resource_metadata="${resourceMetadataUrl(config)}"`];
      if (token)
        params.unshift(
          'error="invalid_token"',
          'error_description="The access token is invalid, expired or revoked."',
        );
      c.header('WWW-Authenticate', `Bearer ${params.join(', ')}`);
      return c.json(
        { jsonrpc: '2.0', error: { code: -32001, message: 'Authentication required.' }, id: null },
        401,
      );
    }
    const server = createMcpServer(env, actor, c.get('analytics'));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void server.close();
    }
  });

  const notAllowed = () =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. This server is stateless; use POST.' },
        id: null,
      }),
      {
        status: 405,
        headers: { 'Content-Type': 'application/json', Allow: 'POST' },
      },
    );
  mcpRoutes.get('/mcp', notAllowed);
  mcpRoutes.delete('/mcp', notAllowed);
  return mcpRoutes;
}
