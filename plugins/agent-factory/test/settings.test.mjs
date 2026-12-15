import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readSettings, writeSettings } from '../scripts/lib/settings.mjs';
import { tempDir } from './tmp.mjs';

test('settings round-trips data and body and writes 0600', () => {
  const dir = tempDir('af-settings-');
  const file = join(dir, '.claude', 'x.local.md');
  const data = {
    role: 'lead',
    pr_number: 112,
    plan_first: false,
    label: 'lead:csv-export',
    n: null,
  };
  writeSettings(file, data, 'body text\n');
  assert.deepEqual(readSettings(file), { data, body: 'body text\n' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, '.claude')), ['x.local.md']);
  assert.equal(readSettings(join(dir, 'missing.md')), null);
});

test('writeSettings never writes through a symlink planted at a temp name', () => {
  const dir = tempDir('af-settings-');
  const file = join(dir, '.claude', 'x.local.md');
  mkdirSync(join(dir, '.claude'));
  const target = join(dir, 'target');
  writeFileSync(target, 'untouched');
  const missing = join(dir, 'missing-target');
  // The temp name this used to have, and other names a lead could guess.
  const planted = [`${file}.${process.pid}.tmp`, `${file}.tmp`, `${file}.0.tmp`];
  symlinkSync(target, planted[0]);
  symlinkSync(target, planted[1]);
  symlinkSync(missing, planted[2]);
  // The file itself as a symlink is replaced, not followed.
  symlinkSync(target, file);
  writeSettings(file, { role: 'lead' }, 'body\n');
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
  assert.equal(lstatSync(missing, { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(file).isSymbolicLink(), false);
  assert.deepEqual(readSettings(file), { data: { role: 'lead' }, body: 'body\n' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // Only the planted links and the file are there: no temp file of its own is left.
  assert.deepEqual(
    readdirSync(join(dir, '.claude')).sort(),
    ['x.local.md', ...planted.map((f) => f.slice(join(dir, '.claude').length + 1))].sort(),
  );
});

test('writeSettings leaves no temp file behind when the write fails', () => {
  const dir = tempDir('af-settings-');
  const file = join(dir, '.claude', 'x.local.md');
  mkdirSync(file, { recursive: true }); // a folder where the file should go: the rename fails
  assert.throws(() => writeSettings(file, { role: 'lead' }));
  assert.deepEqual(readdirSync(join(dir, '.claude')), ['x.local.md']);
});
