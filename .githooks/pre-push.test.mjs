// Each hook case is a real `git push` to a local bare remote, with core.hooksPath on this folder
// and a stub Biome (run with node, like the real one) that fails when a file contains LINT_ERROR.
// The install cases run the root package.json's `prepare` in throwaway repos; the biome.json case
// runs the real Biome when one is installed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, test } from 'node:test';

const HOOKS = import.meta.dirname;
const REPO = dirname(HOOKS);
const roots = [];
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'NRVO_SKIP_LINT']) delete env[key];

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pre-push-'));
  roots.push(dir);
  return dir;
};
const globalConfig = join(tempDir(), 'gitconfig');
writeFileSync(globalConfig, '');
env.GIT_CONFIG_GLOBAL = globalConfig;
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const git = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=',
      ...args,
    ],
    { cwd, env, encoding: 'utf8', stdio: 'pipe' },
  ).trim();

const commit = (cwd, file, text) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', file);
};

const push = (cwd, args, extra = {}) =>
  spawnSync('git', ['-c', `core.hooksPath=${HOOKS}`, 'push', '-q', 'origin', ...args], {
    cwd,
    env: { ...env, ...extra },
    encoding: 'utf8',
  });

// Not executable on purpose: the hook must run it with node, as it runs the real bin/biome.
const STUB = `const fs = require('node:fs');
const path = require('node:path');
const bad = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (fs.readFileSync(p, 'utf8').includes('LINT_ERROR')) bad.push(path.relative(process.cwd(), p));
  }
};
walk(process.cwd());
for (const p of bad) console.log(p + ' lint/stub LINT_ERROR');
if (bad.length) for (let i = 0; i < 100; i++) console.log('  detail line ' + i);
process.exit(bad.length ? 1 : 0);
`;

function installBiome(dir, version) {
  const pkg = join(dir, 'node_modules', '@biomejs', 'biome');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'bin', 'biome'), STUB, { mode: 0o644 });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@biomejs/biome', version }));
}

// A repo with main pushed to a bare origin and feat/x checked out, adding b.mjs.
function setup({ biome = '2.6.8' } = {}) {
  const root = tempDir();
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
  git(root, 'init', '-q', '-b', 'main', 'repo');
  writeFileSync(join(repo, 'biome.json'), '{}\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules\njunk/\n');
  const lock = { packages: { 'node_modules/@biomejs/biome': { version: '2.6.8' } } };
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(lock));
  writeFileSync(join(repo, 'a.mjs'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'));
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feat/x');
  commit(repo, 'b.mjs', 'export const b = 1;\n');
  if (biome) installBiome(repo, biome);
  return { root, repo };
}

test('a clean push passes', () => {
  const { repo } = setup();
  assert.equal(push(repo, ['feat/x']).status, 0);
});

test('a lint error blocks the push and names the file', () => {
  const { repo } = setup();
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  const r = push(repo, ['feat/x']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /b\.mjs lint\/stub LINT_ERROR/);
  assert.match(r.stderr, /`npm run lint` fails, so CI would fail too/);
});

test('a delete-only push passes', () => {
  const { repo } = setup();
  assert.equal(push(repo, ['feat/x']).status, 0);
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  assert.equal(push(repo, [':feat/x']).status, 0);
});

test('without Biome the push passes with a notice', () => {
  const { repo } = setup({ biome: null });
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  const r = push(repo, ['feat/x']);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /lint not checked: run npm ci/);
});

test("a Biome other than the lockfile's version is not used", () => {
  const { repo } = setup({ biome: '2.6.7' });
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  const r = push(repo, ['feat/x']);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /lint not checked: run npm ci/);
});

test('NRVO_SKIP_LINT=1 skips the check', () => {
  const { repo } = setup();
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  assert.equal(push(repo, ['feat/x'], { NRVO_SKIP_LINT: '1' }).status, 0);
});

test('the pushed commit is linted, not the working tree', () => {
  const { repo } = setup();
  commit(repo, 'b.mjs', 'LINT_ERROR\n');
  writeFileSync(join(repo, 'b.mjs'), 'export const b = 2;\n'); // fixed but not committed
  assert.equal(push(repo, ['feat/x']).status, 1);
});

test('untracked, staged and ignored files with lint errors do not block a clean commit', () => {
  const { repo } = setup();
  writeFileSync(join(repo, 'untracked.mjs'), 'LINT_ERROR\n');
  writeFileSync(join(repo, 'staged.mjs'), 'LINT_ERROR\n');
  git(repo, 'add', 'staged.mjs');
  mkdirSync(join(repo, 'junk'));
  writeFileSync(join(repo, 'junk', 'ignored.mjs'), 'LINT_ERROR\n');
  writeFileSync(join(repo, 'a.mjs'), 'LINT_ERROR\n'); // an uncommitted edit
  const r = push(repo, ['feat/x']);
  assert.equal(r.status, 0, r.stderr);
});

test('a pushed branch that is not checked out is linted', () => {
  const { repo } = setup();
  git(repo, 'checkout', '-qb', 'feat/bad');
  commit(repo, 'c.mjs', 'LINT_ERROR\n');
  git(repo, 'checkout', '-q', 'feat/x');
  const r = push(repo, ['feat/bad']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /c\.mjs lint\/stub LINT_ERROR/);
});

test('a ref that cannot be exported is not checked and passes', () => {
  const { repo } = setup();
  const blob = git(repo, 'hash-object', '-w', 'a.mjs');
  git(repo, 'tag', 'blob-tag', blob);
  const r = push(repo, ['blob-tag']);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /lint not checked/);
});

test("a linked worktree uses the main checkout's Biome only at the lockfile's version", () => {
  const { root, repo } = setup({ biome: '2.6.7' });
  const wt = join(root, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/y', wt);
  commit(wt, 'b.mjs', 'LINT_ERROR\n');
  const mismatched = push(wt, ['feat/y']);
  assert.equal(mismatched.status, 0);
  assert.match(mismatched.stderr, /lint not checked: run npm ci/);
  installBiome(repo, '2.6.8');
  commit(wt, 'c.mjs', 'LINT_ERROR\n'); // something new to push, or git skips the hook
  const matched = push(wt, ['feat/y']);
  assert.equal(matched.status, 1);
  assert.match(matched.stderr, /LINT_ERROR/);
});

// The install: the root package.json's `prepare`, run with npm in a throwaway repo.
function packageRepo(parent = tempDir()) {
  const dir = join(parent, 'pkg');
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  copyFileSync(join(REPO, 'package.json'), join(dir, 'package.json'));
  copyFileSync(join(HOOKS, 'install.mjs'), join(dir, '.githooks', 'install.mjs'));
  return dir;
}
const prepare = (cwd) =>
  spawnSync('npm', ['run', '--silent', 'prepare'], { cwd, env, encoding: 'utf8' });
const hooksPath = (cwd, ...scope) => {
  const r = spawnSync('git', ['config', ...scope, '--get', 'core.hooksPath'], {
    cwd,
    env,
    encoding: 'utf8',
  });
  return r.stdout.trim();
};

test('prepare sets core.hooksPath in a fresh clone', () => {
  const dir = packageRepo();
  git(dir, 'init', '-q');
  assert.equal(prepare(dir).status, 0);
  assert.equal(hooksPath(dir, '--local'), '.githooks');
});

test('prepare leaves an existing core.hooksPath alone, local or global', () => {
  const dir = packageRepo();
  git(dir, 'init', '-q');
  git(dir, 'config', 'core.hooksPath', '.husky');
  const r = prepare(dir);
  assert.equal(r.status, 0);
  assert.equal(hooksPath(dir, '--local'), '.husky');
  assert.match(
    r.stdout + r.stderr,
    /pre-push lint not installed: core\.hooksPath is already \.husky/,
  );

  const other = packageRepo();
  git(other, 'init', '-q');
  writeFileSync(globalConfig, '[core]\n\thooksPath = /etc/company-hooks\n');
  try {
    assert.equal(prepare(other).status, 0);
    assert.equal(hooksPath(other, '--local'), '');
  } finally {
    writeFileSync(globalConfig, '');
  }
});

test('prepare does nothing outside its own checkout', () => {
  const parent = tempDir();
  git(parent, 'init', '-q');
  const vendored = packageRepo(parent); // a copy inside another repo
  assert.equal(prepare(vendored).status, 0);
  assert.equal(hooksPath(parent, '--local'), '');

  const plain = packageRepo(); // no repo at all (a Docker build)
  const r = prepare(plain);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

// biome.json must honour .gitignore, so `npm run lint` in a checkout with ignored scratch files
// (and the hook's export, which has none) agrees with CI.
const realBiome = [
  REPO,
  dirname(git(REPO, 'rev-parse', '--path-format=absolute', '--git-common-dir')),
]
  .map((dir) => join(dir, 'node_modules', '@biomejs', 'biome', 'bin', 'biome'))
  .find((bin) => existsSync(bin));

test('biome.json skips gitignored files', { skip: !realBiome && 'no Biome installed' }, () => {
  const dir = join(tempDir(), 'lint');
  mkdirSync(join(dir, 'junk'), { recursive: true });
  git(dir, 'init', '-q');
  copyFileSync(join(REPO, 'biome.json'), join(dir, 'biome.json'));
  writeFileSync(join(dir, '.gitignore'), 'junk/\n');
  writeFileSync(join(dir, 'ok.mjs'), 'export const ok = 1;\n');
  writeFileSync(join(dir, 'junk', 'bad.mjs'), 'const  bad=1\n');
  const r = spawnSync(process.execPath, [realBiome, 'check', '--colors=off', '.'], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `${basename(realBiome)}: ${r.stdout}${r.stderr}`);
});
