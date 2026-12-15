import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { refusedGhCall } from '../scripts/lib/gh-guard.mjs';
import { tempDir } from './tmp.mjs';

const GH_FACTORY = new URL('../scripts/gh-factory', import.meta.url).pathname;

test('gh guard refuses merging, marking ready and merge API calls', () => {
  const refused = [
    ['pr', 'merge', '12'],
    ['pr', 'merge', '--squash', '12', '--repo', 'o/r'],
    ['pr', 'ready', '12'],
    ['--repo', 'o/r', 'pr', 'ready'],
    ['api', 'repos/o/r/pulls/12/merge', '-X', 'PUT'],
    ['api', '/repos/o/r/pulls/12/merge'],
    ['api', 'repos/o/r/merges', '-f', 'base=main', '-f', 'head=feat/x'],
    ['api', '-XPUT', 'repos/o/r/pulls/12'],
    ['api', '--method', 'put', 'repos/o/r/pulls/12/update-branch'],
    ['api', '--method=PUT', 'repos/o/r/pulls/12'],
    [
      'api',
      'graphql',
      '-f',
      'query=mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }',
    ],
    [
      'api',
      'graphql',
      '-f',
      'query=mutation { markPullRequestReadyForReview(input: {pullRequestId: "x"}) { clientMutationId } }',
    ],
  ];
  for (const args of refused) assert.ok(refusedGhCall(args), args.join(' '));
  const allowed = [
    ['pr', 'view', '12', '--repo', 'o/r', '--comments'],
    ['pr', 'create', '--draft', '--title', 'merge the CSV code'],
    ['pr', 'comment', '12', '--body', 'ready when you are; merge at will'],
    ['api', 'repos/o/r/pulls/12/comments/5/replies', '-F', 'body=@reply.md'],
    ['api', '-X', 'PATCH', 'repos/o/r/pulls/12', '-f', 'body=x'],
    ['run', 'view', '9', '--log-failed'],
    ['issue', 'create', '--title', 'merge sort is slow'],
  ];
  for (const args of allowed) assert.equal(refusedGhCall(args), null, args.join(' '));
});

test('gh-factory exits 2 with one line for a refused call, before fetching any token', () => {
  // No lead file and no credentials: a call that got past the guard would fail with exit 1.
  const cwd = tempDir('af-ghguard-');
  for (const args of [
    ['pr', 'merge', '12'],
    ['pr', 'ready', '12'],
    ['api', 'repos/o/r/pulls/12/merge', '-X', 'PUT'],
  ]) {
    const r = spawnSync(process.execPath, [GH_FACTORY, join(cwd, 'data'), '--', ...args], {
      cwd,
      encoding: 'utf8',
    });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^gh-factory: refused: .+\n$/);
    assert.equal(r.stderr.trim().split('\n').length, 1);
  }
  const ok = spawnSync(
    process.execPath,
    [GH_FACTORY, join(cwd, 'data'), '--', 'pr', 'view', '12'],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(ok.status, 1);
  assert.match(ok.stderr, /cannot get a GitHub token/);
});
