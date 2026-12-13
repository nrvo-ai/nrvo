#!/usr/bin/env node
// PreToolUse guard (Bash): before `git push` or `gh pr create` in a Nrvo checkout, run the
// checkout's own Biome on the files the branch changes and block when it reports errors, so a
// branch does not reach CI failing `npm run lint`. Warnings do not block.
//
// What it lints: the committed content at HEAD of each file changed (added, copied, modified,
// renamed) between the merge-base with origin/main and HEAD, exported with biome.json to a temp
// folder. Uncommitted edits are not part of a push, so they neither pass nor block it.
// Command detection is quote-aware: quoted text, heredoc bodies and comments are ignored, and git
// or gh must start a command (after start of line, ;, &, | or a parenthesis; env assignments may
// precede it). `git push --dry-run`/`-n` and branch deletions (`--delete`, `-d`, `:branch`) pass.
// The directory is the path after `git -C <dir>`, else the last `cd <dir>` followed by &&, ; or a
// newline before the command, else the payload's cwd.
// Known limits: it lints HEAD even when the push names another branch
// (`git push origin other-branch`), and passes silently when there is no merge-base with
// origin/main (a shallow clone, a new repo).
//
// Exit 2 blocks the call; stderr (a header line, then Biome's output) is the reason. When Biome is
// not installed, is refused (lib/biome.mjs: node_modules tracked by git), crashes or times out, it
// prints one {"systemMessage": …} line and exits 0. Anything else (other commands, outside a Nrvo
// checkout or a non-Nrvo origin, no base, no files) exits 0 silently.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  findNrvoRoot,
  GIT_TIMEOUT_MS,
  git,
  isNrvoOrigin,
  lockfileBiomeVersion,
  resolveBiome,
  runBiome,
} from './lib/biome.mjs';
import { cdBefore, findTarget } from './lib/command.mjs';

const MAX_FILES = 500;
const MAX_OUTPUT = 6000;

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let command = '';
  let cwd = process.cwd();
  try {
    const input = JSON.parse(raw);
    command = input?.tool_input?.command ?? '';
    if (typeof input?.cwd === 'string') cwd = input.cwd;
  } catch {
    return 0;
  }
  if (typeof command !== 'string') return 0;

  const target = findTarget(command);
  if (!target) return 0;
  let dir = target.dir ?? cdBefore(command, target.index) ?? cwd;
  if (dir === '~' || dir.startsWith('~/')) dir = join(homedir(), dir.slice(1));
  dir = resolve(cwd, dir);

  const top = existsSync(dir) ? git(dir, 'rev-parse', '--show-toplevel') : null;
  if (!top) return 0;
  const root = findNrvoRoot(top);
  if (root !== resolve(top) || !isNrvoOrigin(root)) return 0;

  let base = null;
  for (const ref of ['origin/main', 'origin/HEAD', 'main']) {
    base = git(root, 'merge-base', ref, 'HEAD');
    if (base) break;
  }
  if (!base) return 0;
  const files = (git(root, 'diff', '-z', '--name-only', '--diff-filter=ACMR', base, 'HEAD') ?? '')
    .split('\0')
    .filter(Boolean);
  if (files.length === 0) return 0;

  const notChecked = (why) => {
    console.log(
      JSON.stringify({
        systemMessage: `nrvo-dev: ${why}, so lint was not checked before this push.`,
      }),
    );
    return 0;
  };

  const biome = resolveBiome(root);
  if (!biome) {
    const version = lockfileBiomeVersion(root) ?? 'latest';
    return notChecked(
      `Biome is not installed in ${root} (run npm ci, or npx -y @biomejs/biome@${version} check .)`,
    );
  }
  if (biome.refused) return notChecked(`Biome was not run (${biome.refused})`);

  // Export the committed files and biome.json, then lint the export.
  const tmp = mkdtempSync(join(tmpdir(), 'nrvo-lint-'));
  try {
    try {
      const tar = execFileSync(
        'git',
        ['-C', root, 'archive', '--format=tar', 'HEAD', '--', 'biome.json', ...files],
        {
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: 256 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      execFileSync('tar', ['-x', '-C', tmp], {
        input: tar,
        timeout: GIT_TIMEOUT_MS,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } catch (e) {
      return notChecked(`the committed files could not be exported (${e.message.split('\n')[0]})`);
    }
    const flags = [
      '--files-ignore-unknown=true',
      '--no-errors-on-unmatched',
      '--diagnostic-level=error',
    ];
    const r = await runBiome(
      biome.bin,
      ['check', ...flags, ...(files.length > MAX_FILES ? ['.'] : ['--', ...files])],
      { cwd: tmp },
    );
    if (r.status === 0) return 0;
    const output = `${r.stdout}${r.stderr}`.trim();
    if (r.error || r.status === null || !output) {
      return notChecked(
        `Biome (${biome.bin}) failed to run${r.error ? `: ${r.error.message}` : ''}`,
      );
    }
    const list = files.join(' ');
    const fixFiles = list.length <= 300 ? list : '<the files Biome names below>';
    const fixBin = biome.from === 'checkout' ? 'node_modules/.bin/biome' : biome.bin;
    console.error(
      'Biome reports errors in files this branch changes, as committed at HEAD; fix and commit ' +
        `them before pushing: \`${fixBin} check --write ${fixFiles}\` (formatting and safe fixes), ` +
        'then `npm run lint`. This gate checks only the changed files; `npm run lint` (the whole ' +
        'repo, as CI runs it) is the real check.\n' +
        (output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}\n… (output cut)` : output),
    );
    return 2;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

process.exit(await main());
