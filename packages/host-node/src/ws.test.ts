// WebSocket routing without a variant: a real HTTP server on a free port, sockets registered by
// path prefix, a guard that rejects, and a path nobody registered.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { attachWebSockets, heartbeat, registerWs } from './ws.ts';

let server: Server;
let base: string;

beforeAll(async () => {
  registerWs('/ws/echo/', (ws, _req, url) => {
    const stop = heartbeat(ws);
    ws.on('close', stop);
    ws.send(`hello ${url.pathname.slice('/ws/echo/'.length)}`);
  });
  registerWs(
    '/ws/closed/',
    () => {},
    async (_req, url) => (url.searchParams.has('token') ? true : 401),
  );
  registerWs(
    '/ws/forbidden/',
    () => {},
    async () => false,
  );
  server = createServer((_req, res) => res.end());
  attachWebSockets(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

/** The first message, or the HTTP status the upgrade was refused with. */
function open(path: string): Promise<string | number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base}${path}`);
    ws.on('message', (m) => {
      resolve(m.toString());
      ws.close();
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', (e) => reject(e));
  });
}

describe('attachWebSockets', () => {
  it('routes an upgrade to the handler registered for its path prefix', async () => {
    expect(await open('/ws/echo/abc')).toBe('hello abc');
  });

  it('answers a guard refusal with its status (403 for false) and unknown paths with 404', async () => {
    expect(await open('/ws/closed/x')).toBe(401);
    expect(await open('/ws/forbidden/x')).toBe(403);
    expect(await open('/ws/nothing')).toBe(404);
  });
});
