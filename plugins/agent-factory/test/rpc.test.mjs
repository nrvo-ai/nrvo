import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FactoryError, rpc } from '../scripts/lib/rpc.mjs';
import { startFakeFactory } from './fake-factory.mjs';

test('rpc posts the op with the bearer token and returns data', async () => {
  const f = await startFakeFactory({ 'inbox.wait': (input) => ({ got: input.waitSec }) });
  try {
    const data = await rpc({ factoryUrl: f.url, token: 'tok-1' }, 'inbox.wait', { waitSec: 5 });
    assert.deepEqual(data, { got: 5 });
    assert.deepEqual(f.calls, [{ op: 'inbox.wait', input: { waitSec: 5 }, auth: 'Bearer tok-1' }]);
  } finally {
    await f.close();
  }
});

test('rpc throws FactoryError with the envelope code', async () => {
  const f = await startFakeFactory({
    'card.get': () => ({ error: { code: 'not_found', message: 'no such card' }, status: 404 }),
  });
  try {
    await assert.rejects(
      rpc({ factoryUrl: f.url, token: 't' }, 'card.get', {}),
      (e) =>
        e instanceof FactoryError &&
        e.code === 'not_found' &&
        e.status === 404 &&
        e.message === 'no such card',
    );
  } finally {
    await f.close();
  }
});

test('rpc maps a refused connection to unavailable', async () => {
  const f = await startFakeFactory({});
  const url = f.url;
  await f.close();
  await assert.rejects(
    rpc({ factoryUrl: url, token: 't' }, 'x', {}),
    (e) => e instanceof FactoryError && e.code === 'unavailable' && e.status === 0,
  );
});

test('rpc maps a non-JSON reply to unavailable', async () => {
  const fetchImpl = async () => new Response('<html>bad gateway</html>', { status: 502 });
  await assert.rejects(
    rpc({ factoryUrl: 'http://x', token: 't' }, 'x', {}, { fetchImpl }),
    (e) => e instanceof FactoryError && e.code === 'unavailable' && e.status === 502,
  );
});

test('rpc never puts the token in the error message', async () => {
  const token = 'super-secret-token-123';
  const failing = async () => {
    throw new Error(`connect failed, header Authorization: Bearer ${token}`);
  };
  await assert.rejects(
    rpc({ factoryUrl: 'http://x', token }, 'x', {}, { fetchImpl: failing }),
    (e) => {
      assert.equal(e.code, 'unavailable');
      assert.ok(!e.message.includes(token));
      assert.ok(!String(e.stack).includes(token));
      return true;
    },
  );
  const f = await startFakeFactory({
    x: () => ({ error: { code: 'forbidden', message: 'nope' } }),
  });
  try {
    await assert.rejects(
      rpc({ factoryUrl: f.url, token }, 'x', {}),
      (e) => !e.message.includes(token),
    );
  } finally {
    await f.close();
  }
});

test('rpc aborts a call that outlives timeoutMs as unavailable', async () => {
  const f = await startFakeFactory({ 'inbox.wait': () => new Promise(() => {}) });
  try {
    const started = Date.now();
    await assert.rejects(
      rpc({ factoryUrl: f.url, token: 't' }, 'inbox.wait', {}, { timeoutMs: 50 }),
      (e) => e instanceof FactoryError && e.code === 'unavailable' && e.status === 0,
    );
    assert.ok(Date.now() - started < 2_000);
  } finally {
    await f.close();
  }
});

test('the fake factory answers a malformed op path and survives a dropped request', async () => {
  const f = await startFakeFactory({ ping: () => 'pong' });
  try {
    const res = await fetch(`${f.url}/api/rpc/%E0%A4%A`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'bad_request');

    // A client that sends half a body and hangs up.
    const { request } = await import('node:http');
    await new Promise((resolve) => {
      const req = request(`${f.url}/api/rpc/ping`, {
        method: 'POST',
        headers: { 'content-length': '100' },
      });
      req.on('error', () => {});
      req.write('{"a":', () => {
        req.destroy();
        setTimeout(resolve, 50);
      });
    });

    assert.equal(await rpc({ factoryUrl: f.url, token: 't' }, 'ping', {}), 'pong');
  } finally {
    await f.close();
  }
});
