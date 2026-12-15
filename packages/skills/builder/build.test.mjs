import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { buildFiles, diffFiles, formatJson, writeFiles } from './build.mjs';

const put = (root, path, text, mode) => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (mode) chmodSync(file, mode);
};

const plugin = (name, version) =>
  `${JSON.stringify({ name, version, description: `The ${name} plugin.` }, null, 2)}\n`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'skills-'));
  const skills = join(root, 'packages/skills');
  put(
    skills,
    'plugins.json',
    JSON.stringify({
      marketplace: { name: 'm', description: 'Test.', owner: { name: 'O' } },
      plugins: [
        { name: 'a', source: 'a', shared: ['scripts/x.mjs'], marketplace: { tags: ['t1', 't2'] } },
        { name: 'b', source: 'bee', shared: ['scripts/x.mjs'] },
      ],
      external: [{ name: 'ext', source: { source: 'git-subdir', url: 'u' }, version: '9' }],
    }),
  );
  put(skills, 'a/.claude-plugin/plugin.json', plugin('a', '1.2.3'));
  put(skills, 'a/skills/s/SKILL.md', '---\nname: s\n---\nBody\n');
  put(skills, 'a/scripts/run', '#!/bin/sh\necho hi\n', 0o755);
  put(skills, 'bee/.claude-plugin/plugin.json', plugin('b', '0.1.0'));
  put(skills, 'shared/scripts/x.mjs', 'export const x = 1;\n');
  return { root, skills };
}

const names = ['a', 'b'];

test('copies each plugin with its shared files and a GENERATED.md', () => {
  const { root, skills } = fixture();
  const files = buildFiles(skills);
  assert.equal(
    files.get('plugins/a/skills/s/SKILL.md').data.toString(),
    '---\nname: s\n---\nBody\n',
  );
  assert.equal(files.get('plugins/a/scripts/x.mjs').data.toString(), 'export const x = 1;\n');
  assert.ok(files.has('plugins/b/scripts/x.mjs'));
  assert.ok(files.has('plugins/b/.claude-plugin/plugin.json'));
  assert.match(files.get('plugins/a/GENERATED.md').data.toString(), /packages\/skills\/a\//);
  assert.match(files.get('plugins/b/GENERATED.md').data.toString(), /packages\/skills\/bee\//);
  rmSync(root, { recursive: true });
});

test('keeps a source root CLAUDE.md out of the plugin', () => {
  const { root, skills } = fixture();
  put(skills, 'a/CLAUDE.md', 'notes for people changing a\n');
  put(skills, 'a/skills/s/CLAUDE.md', 'nested\n');
  const files = buildFiles(skills);
  assert.equal(files.has('plugins/a/CLAUDE.md'), false);
  assert.ok(files.has('plugins/a/skills/s/CLAUDE.md'));
  rmSync(root, { recursive: true });
});

test('writes the marketplace from plugin.json', () => {
  const { root, skills } = fixture();
  const market = JSON.parse(buildFiles(skills).get('.claude-plugin/marketplace.json').data);
  assert.equal(market.name, 'm');
  assert.deepEqual(market.owner, { name: 'O' });
  assert.deepEqual(market.plugins[0], {
    name: 'a',
    source: './plugins/a',
    description: 'The a plugin.',
    version: '1.2.3',
    tags: ['t1', 't2'],
  });
  assert.equal(market.plugins[1].version, '0.1.0');
  assert.deepEqual(market.plugins[2], {
    name: 'ext',
    source: { source: 'git-subdir', url: 'u' },
    version: '9',
  });
  rmSync(root, { recursive: true });
});

test('writes JSON the way Biome formats it', () => {
  assert.equal(
    formatJson({ a: ['x', 'y'], b: [{ c: 1 }], d: [], e: {} }),
    '{\n  "a": ["x", "y"],\n  "b": [\n    {\n      "c": 1\n    }\n  ],\n  "d": [],\n  "e": {}\n}\n',
  );
  const long = Array.from({ length: 12 }, (_, i) => `word${i}xx`);
  assert.equal(formatJson({ k: long }).split('\n').length, 5 + long.length);
});

test('refuses a shared file the plugin also has', () => {
  const { root, skills } = fixture();
  put(skills, 'a/scripts/x.mjs', 'own\n');
  assert.throws(() => buildFiles(skills), /scripts\/x\.mjs/);
  rmSync(root, { recursive: true });
});

test('refuses a missing shared file', () => {
  const { root, skills } = fixture();
  rmSync(join(skills, 'shared/scripts/x.mjs'));
  assert.throws(() => buildFiles(skills), /scripts\/x\.mjs/);
  rmSync(root, { recursive: true });
});

test('refuses a plugin.json name that differs from the config', () => {
  const { root, skills } = fixture();
  put(skills, 'bee/.claude-plugin/plugin.json', plugin('bee', '0.1.0'));
  assert.throws(() => buildFiles(skills), /bee/);
  rmSync(root, { recursive: true });
});

test('keeps the executable bit', () => {
  const { root, skills } = fixture();
  const files = buildFiles(skills);
  assert.ok(files.get('plugins/a/scripts/run').mode & 0o111);
  assert.equal(files.get('plugins/a/skills/s/SKILL.md').mode & 0o111, 0);
  writeFiles(root, files, names);
  assert.ok(statSync(join(root, 'plugins/a/scripts/run')).mode & 0o111);
  rmSync(root, { recursive: true });
});

test('removes files the source no longer has', () => {
  const { root, skills } = fixture();
  put(root, 'plugins/a/old.md', 'stale\n');
  put(root, 'plugins/CLAUDE.md', 'pointer\n');
  put(root, 'plugins/other/x', 'kept\n');
  writeFiles(root, buildFiles(skills), names);
  assert.equal(existsSync(join(root, 'plugins/a/old.md')), false);
  assert.equal(readFileSync(join(root, 'plugins/CLAUDE.md'), 'utf8'), 'pointer\n');
  assert.equal(readFileSync(join(root, 'plugins/other/x'), 'utf8'), 'kept\n');
  rmSync(root, { recursive: true });
});

test('check reports changed, missing and extra', () => {
  const { root, skills } = fixture();
  const files = buildFiles(skills);
  writeFiles(root, files, names);
  assert.deepEqual(diffFiles(root, files, names), { changed: [], missing: [], extra: [] });
  writeFileSync(join(root, 'plugins/a/skills/s/SKILL.md'), 'edited\n');
  rmSync(join(root, 'plugins/b/scripts/x.mjs'));
  put(root, 'plugins/b/new.md', 'new\n');
  chmodSync(join(root, 'plugins/a/scripts/run'), 0o644);
  assert.deepEqual(diffFiles(root, files, names), {
    changed: ['plugins/a/scripts/run', 'plugins/a/skills/s/SKILL.md'],
    missing: ['plugins/b/scripts/x.mjs'],
    extra: ['plugins/b/new.md'],
  });
  writeFiles(root, files, names);
  assert.deepEqual(diffFiles(root, files, names), { changed: [], missing: [], extra: [] });
  rmSync(root, { recursive: true });
});

test('is deterministic', () => {
  const { root, skills } = fixture();
  const one = buildFiles(skills);
  const two = buildFiles(skills);
  assert.deepEqual([...one.keys()], [...two.keys()]);
  for (const [path, file] of one) assert.ok(file.data.equals(two.get(path).data), path);
  rmSync(root, { recursive: true });
});

test('imports only node builtins', () => {
  for (const name of ['build.mjs', 'cli.mjs']) {
    const text = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
    for (const [, from] of text.matchAll(/\bfrom\s+'([^']+)'/g)) {
      assert.ok(from.startsWith('node:') || from.startsWith('./'), `${name} imports ${from}`);
    }
  }
});

test('in a git checkout, leaves out ignored files and keeps ignored output', () => {
  const { root, skills } = fixture();
  execFileSync('git', ['init', '-q', root]);
  put(root, '.gitignore', 'node_modules/\nplugins/*/evals/results/\n');
  put(skills, 'a/node_modules/dep/index.js', 'ignored\n');
  put(skills, 'a/new.md', 'untracked but not ignored\n');
  const files = buildFiles(skills);
  assert.equal(files.has('plugins/a/node_modules/dep/index.js'), false);
  assert.ok(files.has('plugins/a/new.md'));
  writeFiles(root, files, names);
  put(root, 'plugins/a/evals/results/run.json', '{}\n');
  assert.deepEqual(diffFiles(root, files, names), { changed: [], missing: [], extra: [] });
  put(root, 'plugins/a/stray.md', 'stray\n');
  writeFiles(root, files, names);
  assert.equal(existsSync(join(root, 'plugins/a/stray.md')), false);
  assert.equal(readFileSync(join(root, 'plugins/a/evals/results/run.json'), 'utf8'), '{}\n');
  rmSync(root, { recursive: true });
});

test('in a git checkout, stops when git fails instead of listing ignored files', () => {
  const { root, skills } = fixture();
  execFileSync('git', ['init', '-q', root]);
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = join(root, 'no-such-git-dir');
  try {
    assert.throws(() => buildFiles(skills), /git/);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
  rmSync(root, { recursive: true });
});
