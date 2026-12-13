// Git pre-push hook: runs CI's Lint step (`biome check .`, the whole repo) on each pushed commit
// and blocks a push that would fail it. Each commit is exported to a temp folder with `git archive`,
// so Biome sees exactly what is pushed: no uncommitted edits, untracked or ignored files, and refs
// that are not checked out are covered too. It blocks only on Biome errors; anything else (no
// Biome, another Biome version than the lockfile pins, an export that fails) prints
// "lint not checked" and lets the push through. It never fixes anything: a hook cannot amend the
// commits being pushed.
// Bypass: `git push --no-verify` or NRVO_SKIP_LINT=1. Installed by `npm install` (install.mjs).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const say = (line) => process.stderr.write(`${line}\n`);

const git = (...args) => {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
};

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

// { bin, version } of the Biome npm installed under `dir`, or null.
function biomeIn(dir) {
  const pkg = join(dir, 'node_modules', '@biomejs', 'biome');
  const bin = join(pkg, 'bin', 'biome');
  const version = readJson(join(pkg, 'package.json'))?.version;
  return existsSync(bin) && version ? { bin, version } : null;
}

// The checkout's own Biome; a linked worktree without one borrows the main checkout's (not for a
// bare repo or a separate git dir, where the common dir's parent is not a checkout).
function findBiome(top) {
  const own = top && biomeIn(top);
  if (own) return own;
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!common || basename(common) !== '.git') return null;
  if (git('rev-parse', '--is-bare-repository') !== 'false') return null;
  const main = dirname(common);
  return main === top ? null : biomeIn(main);
}

// Biome's verdict on one exported tree: 'pass', 'fail' (output printed) or 'unchecked'.
function lintTree(tree, label, biome) {
  const dir = mkdtempSync(join(tmpdir(), 'nrvo-pre-push-'));
  try {
    const archive = spawnSync('git', ['archive', '--format=tar', tree], {
      maxBuffer: 1024 * 1024 * 1024,
    });
    const tar =
      archive.status === 0 ? spawnSync('tar', ['-x', '-C', dir], { input: archive.stdout }) : null;
    if (tar?.status !== 0) {
      say(`lint not checked for ${label}: could not export it`);
      return 'unchecked';
    }
    const pinned = readJson(join(dir, 'package-lock.json'))?.packages?.[
      'node_modules/@biomejs/biome'
    ]?.version;
    if (pinned !== biome.version) {
      say(`lint not checked: run npm ci (Biome ${biome.version} installed, ${pinned} pinned)`);
      return 'unchecked';
    }
    const run = spawnSync(
      process.execPath,
      [biome.bin, 'check', '--colors=off', '--diagnostic-level=error', '--max-diagnostics=10', '.'],
      { cwd: dir, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
    );
    if (run.error || run.status === null) {
      say(
        `lint not checked for ${label}: ${run.error?.message ?? `Biome stopped (${run.signal})`}`,
      );
      return 'unchecked';
    }
    if (run.status === 0) return 'pass';
    const output = `${run.stdout}${run.stderr}`.trimEnd().split('\n');
    say(`Biome errors in ${label}:`);
    say(output.slice(0, 200).join('\n'));
    if (output.length > 200) say(`… ${output.length - 200} more lines`);
    return 'fail';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  if (process.env.NRVO_SKIP_LINT === '1') {
    say('lint skipped (NRVO_SKIP_LINT=1)');
    return 0;
  }

  // stdin: `<local ref> <local sha> <remote ref> <remote sha>` per pushed ref; an all-zero local
  // sha deletes the remote ref.
  const pushed = readFileSync(0, 'utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([ref, sha]) => ref && sha && !/^0+$/.test(sha));
  if (pushed.length === 0) return 0;

  const biome = findBiome(git('rev-parse', '--show-toplevel'));
  if (!biome) {
    say('lint not checked: run npm ci');
    return 0;
  }

  const seen = new Set();
  let failed = false;
  for (const [ref, sha] of pushed) {
    const tree = git('rev-parse', '--verify', '-q', `${sha}^{tree}`);
    if (!tree) {
      say(`lint not checked for ${ref}: not a commit`);
      continue;
    }
    if (seen.has(tree)) continue;
    seen.add(tree);
    if (lintTree(tree, `${ref} (${sha.slice(0, 12)})`, biome) === 'fail') failed = true;
  }
  if (!failed) return 0;
  say(
    "`npm run lint` fails, so CI would fail too. Run `npx biome check --write .` (formatting and safe fixes), fix any remaining errors by hand, commit, and push again. If the errors are in files this branch doesn't touch, rebase on origin/main. Humans can bypass with `git push --no-verify`.",
  );
  return 1;
}

process.exit(main());
