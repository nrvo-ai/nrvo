import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FactoryError } from '../scripts/lib/rpc.mjs';
import {
  ensureCredentials,
  RUNNER_DATA,
  runnerDataDir,
  SetupError,
} from '../scripts/lib/runner-credentials.mjs';
import { tempDir } from './tmp.mjs';

const fakeRpc = (fail) => {
  const calls = [];
  const rpcImpl = async (creds, op) => {
    calls.push({ creds, op });
    if (fail) throw new FactoryError(fail, 'nope');
    return { userId: 'u1' };
  };
  return { calls, rpcImpl };
};
const saved = (dir) => JSON.parse(readFileSync(join(dir, 'credentials.json'), 'utf8'));

test('runnerDataDir is under the home folder', () => {
  assert.equal(RUNNER_DATA, '~/.agent-factory/runner');
  assert.equal(runnerDataDir('/home/x'), '/home/x/.agent-factory/runner');
});

test('saved credentials are used as they are', async () => {
  const dataDir = join(tempDir('af-rc-'), 'runner');
  const env = { FACTORY_URL: 'https://f.example/', FACTORY_TOKEN: 'tok' };
  await ensureCredentials({ dataDir, env, ask: async () => null, rpcImpl: fakeRpc().rpcImpl });
  const { calls, rpcImpl } = fakeRpc();
  const creds = await ensureCredentials({ dataDir, env: {}, ask: async () => null, rpcImpl });
  assert.deepEqual(creds, { factoryUrl: 'https://f.example', token: 'tok' });
  assert.equal(calls.length, 0);
});

test('first run takes FACTORY_URL and FACTORY_TOKEN from the environment, checks them and saves 0600', async () => {
  const dataDir = join(tempDir('af-rc-'), 'runner');
  const { calls, rpcImpl } = fakeRpc();
  const env = { FACTORY_URL: 'https://f.example/', FACTORY_TOKEN: 'tok' };
  const creds = await ensureCredentials({ dataDir, env, ask: async () => null, rpcImpl });
  assert.deepEqual(creds, { factoryUrl: 'https://f.example', token: 'tok' });
  assert.deepEqual(
    calls.map((c) => c.op),
    ['me.get'],
  );
  assert.deepEqual(saved(dataDir), creds);
  assert.equal(statSync(join(dataDir, 'credentials.json')).mode & 0o777, 0o600);
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
});

test('first run asks when the environment has none', async () => {
  const dataDir = join(tempDir('af-rc-'), 'runner');
  const asked = [];
  const ask = async (question, opts = {}) => {
    asked.push({ question, secret: opts.secret === true });
    return opts.secret ? 'tok' : 'https://f.example';
  };
  await ensureCredentials({ dataDir, env: {}, ask, rpcImpl: fakeRpc().rpcImpl });
  assert.equal(asked.length, 2);
  assert.equal(asked[0].secret, false);
  assert.equal(asked[1].secret, true);
  assert.equal(saved(dataDir).token, 'tok');
});

test('without a terminal or environment it throws a SetupError naming FACTORY_URL and FACTORY_TOKEN', async () => {
  const dataDir = join(tempDir('af-rc-'), 'runner');
  await assert.rejects(
    ensureCredentials({ dataDir, env: {}, ask: async () => null, rpcImpl: fakeRpc().rpcImpl }),
    (e) =>
      e instanceof SetupError && /FACTORY_URL/.test(e.message) && /FACTORY_TOKEN/.test(e.message),
  );
});

test('a token Factory refuses is not saved, and the error never shows it', async () => {
  const dataDir = join(tempDir('af-rc-'), 'runner');
  const env = { FACTORY_URL: 'https://f.example', FACTORY_TOKEN: 'tok-secret' };
  await assert.rejects(
    ensureCredentials({
      dataDir,
      env,
      ask: async () => null,
      rpcImpl: fakeRpc('unauthenticated').rpcImpl,
    }),
    (e) => e instanceof SetupError && !e.message.includes('tok-secret'),
  );
  assert.throws(() => readFileSync(join(dataDir, 'credentials.json')));
});

test('force replaces saved credentials', async () => {
  const dataDir = join(tempDir('af-rc-'), 'runner');
  const first = { FACTORY_URL: 'https://f.example', FACTORY_TOKEN: 'old' };
  await ensureCredentials({
    dataDir,
    env: first,
    ask: async () => null,
    rpcImpl: fakeRpc().rpcImpl,
  });
  const second = { FACTORY_URL: 'https://f.example', FACTORY_TOKEN: 'new' };
  await ensureCredentials({
    dataDir,
    env: second,
    ask: async () => null,
    rpcImpl: fakeRpc().rpcImpl,
    force: true,
  });
  assert.equal(saved(dataDir).token, 'new');
});

test('an unreachable Factory says so, with the URL', async () => {
  const dataDir = join(tempDir('af-rc-'), 'runner');
  const env = { FACTORY_URL: 'http://127.0.0.1:9', FACTORY_TOKEN: 'tok' };
  await assert.rejects(
    ensureCredentials({
      dataDir,
      env,
      ask: async () => null,
      rpcImpl: fakeRpc('unavailable').rpcImpl,
    }),
    (e) =>
      e instanceof SetupError && /Cannot reach Factory at http:\/\/127\.0\.0\.1:9/.test(e.message),
  );
});
