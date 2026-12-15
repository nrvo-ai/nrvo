// A fake Factory HTTP server for tests: POST /api/rpc/<op> with the real reply envelope, plus
// plain GET routes.
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';

const STATUS_BY_CODE = {
  bad_request: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unavailable: 503,
};

// With `tls` ({ key, cert }), it serves https on `localhost` instead of http on 127.0.0.1.
export async function startFakeFactory(handlers = {}, { tls } = {}) {
  const table = { ...handlers };
  const calls = [];
  const listener = async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    // Plain GET routes (Factory's /api/capabilities, GitHub's REST API in tests): a handler named
    // `GET <path>` returns { status?, body } and the body is sent as is, with no envelope.
    if (req.method === 'GET') {
      const path = decodeURIComponent((req.url ?? '').split('?')[0]);
      calls.push({ op: `GET ${path}`, auth: req.headers.authorization });
      const handler = table[`GET ${path}`];
      if (!handler) return send(404, { message: 'Not Found' });
      const out = await handler();
      return send(out.status ?? 200, out.body);
    }
    const m = /^\/api\/rpc\/([^/?]+)/.exec(req.url ?? '');
    if (req.method !== 'POST' || !m)
      return send(404, { ok: false, error: { code: 'not_found', message: 'no route' } });
    // A malformed path, bad JSON or a client that hangs up mid-body is answered (or dropped),
    // never left as an unhandled rejection that would crash the test process.
    let op;
    let input = {};
    try {
      op = decodeURIComponent(m[1]);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      input = raw ? JSON.parse(raw) : {};
    } catch {
      if (res.destroyed || req.destroyed) return;
      return send(400, { ok: false, error: { code: 'bad_request', message: 'bad path or body' } });
    }
    calls.push({ op, input, auth: req.headers.authorization });
    const handler = table[op];
    if (!handler)
      return send(404, { ok: false, error: { code: 'not_found', message: `unknown op ${op}` } });
    try {
      const out = await handler(input);
      if (out && typeof out === 'object' && out.error) {
        const { code, message } = out.error;
        return send(out.status ?? STATUS_BY_CODE[code] ?? 500, {
          ok: false,
          error: { code, message },
        });
      }
      send(200, { ok: true, data: out });
    } catch (e) {
      send(500, { ok: false, error: { code: 'unavailable', message: String(e?.message ?? e) } });
    }
  };
  const server = tls ? createTlsServer(tls, listener) : createServer(listener);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = tls
    ? `https://localhost:${server.address().port}`
    : `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    calls,
    setHandler(op, fn) {
      table[op] = fn;
    },
    close() {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
