import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './tmp.mjs';

const script = new URL('../scripts/write-credentials.mjs', import.meta.url).pathname;

function run(env) {
  const data = tempDir('af-cred-');
  const r = spawnSync(process.execPath, [script], {
    env: { PATH: process.env.PATH, CLAUDE_PLUGIN_DATA: data, ...env },
    encoding: 'utf8',
  });
  return { r, file: join(data, 'credentials.json') };
}

test('write-credentials writes 0600 JSON from the plugin options and never prints', () => {
  const { r, file } = run({
    CLAUDE_PLUGIN_OPTION_FACTORY_URL: 'https://f.example',
    CLAUDE_PLUGIN_OPTION_FACTORY_TOKEN: 'secret-token',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    factoryUrl: 'https://f.example',
    token: 'secret-token',
  });
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('write-credentials does nothing when an option is missing', () => {
  for (const env of [
    { CLAUDE_PLUGIN_OPTION_FACTORY_URL: 'https://f.example' },
    { CLAUDE_PLUGIN_OPTION_FACTORY_TOKEN: 't' },
  ]) {
    const { r, file } = run(env);
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
    assert.equal(existsSync(file), false);
  }
});

test('write-credentials saves the Factory URL without a trailing slash', () => {
  const { r, file } = run({
    CLAUDE_PLUGIN_OPTION_FACTORY_URL: 'https://f.example/',
    CLAUDE_PLUGIN_OPTION_FACTORY_TOKEN: 'secret-token',
  });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).factoryUrl, 'https://f.example');
});
