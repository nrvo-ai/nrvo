// Needs Docker and a git ref that has the fixture scripts; the user's own containers may be
// stopped or absent (they are only read, to check their state is unchanged). Run with
// NRVO_STACK_IT=1 (NRVO_IT_DATA_DIR sets the data folder, NRVO_IT_REF the git ref).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { userContainerStates } from './docker-stub.mjs';
import { ensureFixture } from './fixture.mjs';

const skip = !process.env.NRVO_STACK_IT;
const here = fileURLToPath(new URL('.', import.meta.url));
// The checkout this file is in (a worktree is fine: it has the fixture scripts and its own settings).
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  cwd: here,
  encoding: 'utf8',
}).trim();
const dataDir = process.env.NRVO_IT_DATA_DIR || mkdtempSync(join(tmpdir(), 'nrvo-fixture-it-'));
const ref = process.env.NRVO_IT_REF || 'HEAD';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const leftovers = () => [
  ...docker('ps', '-a', '--filter', 'label=nrvo.dev.fixture-build', '--format', '{{.Names}}')
    .split('\n')
    .filter(Boolean),
  ...docker('volume', 'ls', '--filter', 'label=nrvo.dev.fixture-build', '--format', '{{.Name}}')
    .split('\n')
    .filter(Boolean),
];

let userBefore;
before(() => {
  if (!skip) userBefore = userContainerStates();
});
after(() => {
  if (!skip) assert.deepEqual(userContainerStates(), userBefore, "the user's containers");
});

for (const app of ['autologger', 'study'])
  test(`builds the ${app} fixture in a throwaway compose project`, {
    skip,
    timeout: 20 * 60 * 1000,
  }, async () => {
    const out = await ensureFixture(root, app, { dataDir, ref });
    assert.deepEqual(Object.keys(out), ['key', 'dir']);
    assert.ok(existsSync(join(out.dir, 'done')));
    assert.ok(statSync(join(out.dir, 'dump.pgc')).size > 1000, 'a real dump');
    const meta = JSON.parse(readFileSync(join(out.dir, 'meta.json'), 'utf8'));
    assert.equal(meta.app, app);
    assert.equal(meta.storage, true);
    assert.ok(JSON.parse(readFileSync(join(out.dir, 'answers.json'), 'utf8')));
    assert.deepEqual(leftovers(), [], 'no fixture-build container or volume left');
    // a second call finds everything in place, without Docker work
    const again = await ensureFixture(root, app, { dataDir, ref });
    assert.equal(again.key, out.key);
  });
