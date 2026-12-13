#!/usr/bin/env node
// PreToolUse guard (Bash): before `git push` or `gh pr create` in a Nrvo checkout, run the
// checkout's own Biome on the files the branch changes (committed and uncommitted changes to
// tracked files since the merge-base with origin/main) and block when it reports errors, so a
// branch does not reach CI failing `npm run lint`. Warnings do not block.
// The directory is the path after `git -C <dir>`, else the last `cd <dir> &&` before the command,
// else the payload's cwd. Branch deletions (`push --delete`, `-d`, `:branch`) pass.
// Exit 2 blocks the call; stderr (a header line, then Biome's output) is the reason. When Biome is
// not installed, crashes or times out, prints one {"systemMessage": …} line and exits 0.
// Anything else (other commands, outside a Nrvo checkout, no base, no files) exits 0 silently.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { findNrvoRoot, lockfileBiomeVersion, resolveBiome, runBiome } from './lib/biome.mjs';

const MAX_FILES = 500;
const MAX_OUTPUT = 6000;
const ARG = `("[^"]*"|'[^']*'|[^\\s;&|]+)`;

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let command = '';
let cwd = process.cwd();
try {
  const input = JSON.parse(raw);
  command = input?.tool_input?.command ?? '';
  if (typeof input?.cwd === 'string') cwd = input.cwd;
} catch {
  process.exit(0);
}
if (typeof command !== 'string') process.exit(0);

const unquote = (s) => s.replace(/^(["'])(.*)\1$/, '$2');

// The push or PR-create command, its index in the command line, and its `git -C` directory.
function findTarget() {
  const push = new RegExp(
    `\\bgit((?:\\s+(?:-C\\s+${ARG}|-c\\s+\\S+|--?[\\w-]+(?:=\\S+)?))*)\\s+push\\b([^;&|\\n]*)`,
  ).exec(command);
  if (push) {
    const rest = push[3] ?? '';
    if (/(^|\s)(--delete|-d)(\s|=|$)/.test(rest) || /(^|\s)\+?:\S/.test(rest)) return null;
    const dashC = new RegExp(`-C\\s+${ARG}`).exec(push[1] ?? '');
    return { index: push.index, dir: dashC ? unquote(dashC[1]) : null };
  }
  const pr = /\bgh\s+pr\s+create\b/.exec(command);
  return pr ? { index: pr.index, dir: null } : null;
}

const target = findTarget();
if (!target) process.exit(0);

let dir = target.dir;
if (!dir) {
  const cds = [...command.matchAll(new RegExp(`(?:^|[;&|(]|\\n)\\s*cd\\s+${ARG}\\s*&&`, 'g'))];
  const last = cds.filter((m) => m.index < target.index).at(-1);
  dir = last ? unquote(last[1]) : cwd;
}
if (dir === '~' || dir.startsWith('~/')) dir = join(homedir(), dir.slice(1));
dir = resolve(cwd, dir);

const git = (...args) => {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
};

const top = existsSync(dir) ? git('rev-parse', '--show-toplevel') : null;
if (!top) process.exit(0);
const root = findNrvoRoot(top);
if (root !== resolve(top)) process.exit(0);

let base = null;
for (const ref of ['origin/main', 'origin/HEAD', 'main']) {
  base = git('merge-base', ref, 'HEAD');
  if (base) break;
}
if (!base) process.exit(0);
const files = (git('diff', '--name-only', '--diff-filter=ACMR', base) ?? '')
  .split('\n')
  .filter((f) => f && existsSync(join(root, f)));
if (files.length === 0) process.exit(0);

const notChecked = (why) => {
  console.log(
    JSON.stringify({
      systemMessage: `nrvo-dev: ${why}, so lint was not checked before this push.`,
    }),
  );
  process.exit(0);
};

const biome = resolveBiome(root);
if (!biome) {
  const version = lockfileBiomeVersion(root) ?? 'latest';
  notChecked(
    `Biome is not installed in ${root} (run npm ci, or npx -y @biomejs/biome@${version} check .)`,
  );
}

const flags = [
  '--files-ignore-unknown=true',
  '--no-errors-on-unmatched',
  '--diagnostic-level=error',
];
const r = runBiome(biome.bin, ['check', ...flags, ...(files.length > MAX_FILES ? ['.'] : files)], {
  cwd: root,
});
if (r.status === 0) process.exit(0);
const output = `${r.stdout}${r.stderr}`.trim();
if (r.error || r.status === null || !output) {
  notChecked(`Biome (${biome.bin}) failed to run${r.error ? `: ${r.error.message}` : ''}`);
}

const list = files.join(' ');
const fixFiles = list.length <= 300 ? list : '<the files Biome names below>';
const fixBin = biome.from === 'checkout' ? 'node_modules/.bin/biome' : biome.bin;
console.error(
  'Biome reports errors in files this branch changes; fix them before pushing: ' +
    `\`${fixBin} check --write ${fixFiles}\` (formatting and safe fixes), then \`npm run lint\`. ` +
    'This gate checks only the changed files; `npm run lint` (the whole repo, as CI runs it) is ' +
    'the real check.\n' +
    (output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}\n… (output cut)` : output),
);
process.exit(2);
