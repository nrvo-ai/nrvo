import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cdBefore, findTarget, mask } from './command.mjs';

test('mask hides quoted text, heredoc bodies and comments, keeping the length', () => {
  const cmd = `git commit -m "a 'b' git push" -F - <<'EOF'\ngit push\nEOF\necho x # gh pr create`;
  const m = mask(cmd);
  assert.equal(m.length, cmd.length);
  assert.doesNotMatch(m, /git push|gh pr create/);
  assert.match(m, /^git commit -m x+ -F - x+\nx+\nx+\necho x x+$/);
});

test('finds real pushes and PR creates only', () => {
  for (const cmd of [
    'git commit -m "then git push it"',
    'echo "git push"',
    'grep -r "gh pr create" docs',
    'gh issue create --body "...gh pr create..."',
    'git push --dry-run',
    'git push -n',
    'git push origin --delete x',
    'git push origin :x',
    'mygit push',
    'git status',
  ]) {
    assert.equal(findTarget(cmd), null, cmd);
  }
  assert.deepEqual(findTarget('git -C "/a b" -c x=y push -u origin x'), { index: 0, dir: '/a b' });
  assert.deepEqual(findTarget('A=1 git push'), { index: 4, dir: null });
  assert.equal(findTarget('npm run lint && gh pr create --draft').index, 16);
  assert.equal(findTarget('(git push)').index, 1);
});

test('cdBefore takes the last cd before the command, after &&, ; or a newline', () => {
  const at = (c) => cdBefore(c, findTarget(c).index);
  assert.equal(at('cd /a && git push'), '/a');
  assert.equal(at('cd /a; git push'), '/a');
  assert.equal(at('cd "/a b"\ngit push'), '/a b');
  assert.equal(at('cd /a && cd /b; git push'), '/b');
  assert.equal(at('git push; cd /a'), null);
  assert.equal(at('echo "cd /a; x"; git push'), null);
});
