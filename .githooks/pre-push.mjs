// Git pre-push hook: runs CI's Lint step (`biome check .` over the whole repo) and blocks a push
// that would fail it, so lint errors are caught before CI. Biome lints the working tree, not the
// pushed commits, so the hook refuses while files the branch changes have uncommitted edits. It
// never fixes anything: a hook cannot amend the commits being pushed.
// Bypass: `git push --no-verify` or NRVO_SKIP_LINT=1. Installed by `npm install` (`prepare`).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const say = (line) => process.stderr.write(`${line}\n`);
const exitWith = (code, line) => {
  say(line);
  return code;
};

const git = (...args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};
const files = (out) => (out ?? '').split('\0').filter(Boolean);

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

// Own node_modules first; a linked worktree without one borrows the main checkout's Biome, but
// only when it is the version the lockfile pins (another version may lint differently than CI).
function findBiome(top) {
  const own = join(top, 'node_modules', '.bin', 'biome');
  if (existsSync(own)) return own;
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir')?.trim();
  if (!common || basename(common) !== '.git') return null;
  if (git('rev-parse', '--is-bare-repository')?.trim() !== 'false') return null;
  const main = dirname(common);
  if (main === top) return null;
  const biome = join(main, 'node_modules', '.bin', 'biome');
  const pinned = readJson(join(top, 'package-lock.json'))?.packages?.['node_modules/@biomejs/biome']
    ?.version;
  const installed = readJson(
    join(main, 'node_modules', '@biomejs', 'biome', 'package.json'),
  )?.version;
  return existsSync(biome) && pinned && installed === pinned ? biome : null;
}

function main() {
  if (process.env.NRVO_SKIP_LINT === '1') return exitWith(0, 'lint skipped (NRVO_SKIP_LINT=1)');

  // stdin: `<local ref> <local sha> <remote ref> <remote sha>` per pushed ref.
  const pushed = readFileSync(0, 'utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([ref, sha]) => ref && sha && !/^0+$/.test(sha));
  if (pushed.length === 0) return 0; // delete-only push

  // The working tree is HEAD: other pushed refs can't be linted from it.
  const head = git('rev-parse', 'HEAD')?.trim();
  for (const [ref, sha] of pushed) {
    if (sha !== head) say(`lint not checked for ${ref}: it is not checked out`);
  }
  if (!pushed.some(([, sha]) => sha === head)) return 0;

  const top = git('rev-parse', '--show-toplevel')?.trim();
  const biome = top && findBiome(top);
  if (!biome) return exitWith(0, 'lint not checked: run npm ci');

  // Uncommitted edits to files the branch changes would be linted instead of what is pushed.
  // Without origin/main every tracked file counts as the branch's.
  const dirty = files(git('diff', '--name-only', '--no-renames', '-z', 'HEAD'));
  const base = git('merge-base', 'origin/main', 'HEAD')?.trim();
  const branch =
    base && new Set(files(git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD')));
  const blocking = branch ? dirty.filter((f) => branch.has(f)) : dirty;
  if (blocking.length > 0) {
    for (const f of blocking.slice(0, 20)) say(`  ${f}`);
    if (blocking.length > 20) say(`  … and ${blocking.length - 20} more`);
    say(
      'the working tree differs from what you push: commit or stash these first (the hook lints the working tree)',
    );
    return 1;
  }

  const run = spawnSync(biome, ['check', '--colors=off', '.'], {
    cwd: top,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) return exitWith(1, `lint failed to run: ${run.error.message}`);
  if (run.status === 0) return 0;
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trimEnd().split('\n');
  say(output.slice(-60).join('\n'));
  if (run.signal) say(`biome was stopped (${run.signal})`);
  say(
    "`npm run lint` fails, so CI would fail too. Run `npx biome check --write .` (formatting and safe fixes), fix any remaining errors by hand, commit, and push again. If the errors are in files this branch doesn't touch, rebase on origin/main. Humans can bypass with `git push --no-verify`.",
  );
  return 1;
}

process.exit(main());
