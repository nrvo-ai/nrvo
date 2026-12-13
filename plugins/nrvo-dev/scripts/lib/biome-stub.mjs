// Test helpers for the Biome hooks: a throwaway Nrvo-like git repo (the Nrvo marker, a biome.json,
// a package-lock.json pinning Biome, origin/main at the first commit, branch feat/x) and a stub
// `node_modules/.bin/biome`, so the tests and CI need no real Biome.
// The stub: `format --write` and `check --write` replace UNFORMATTED with formatted in each file,
// and `check --write` alone also replaces FIXABLE with fixed (a safe lint fix); `check` exits 1
// printing an error for a file containing LINT_ERROR, prints a warning and exits 0 for LINT_WARN,
// and exits 1 with no output for CRASH. For HANG it starts a child that writes "late" into the
// file after 1.5 s and never exits itself (to test that a timeout kills the whole process tree).
// It appends its cwd and args to $BIOME_STUB_LOG.
// Run as a script, it creates a repo and prints its path (used by .github/workflows/plugins.yml).

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.BIOME_STUB_LOG) fs.appendFileSync(process.env.BIOME_STUB_LOG, process.cwd() + ' ' + args.join(' ') + '\\n');
const files = args.slice(1).filter((a) => !a.startsWith('-') && a !== '.' && fs.existsSync(a));
const write = args.includes('--write');
let errors = 0;
(function main() {
for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  if (text.includes('CRASH')) process.exit(1);
  if (text.includes('HANG')) {
    const abs = require('node:path').resolve(f);
    require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").writeFileSync(' + JSON.stringify(abs) + ', "late"), 1500)'], { stdio: 'ignore' });
    setInterval(() => {}, 1000);
    return;
  }
  if (write) {
    let out = text.replaceAll('UNFORMATTED', 'formatted');
    if (args[0] === 'check') out = out.replaceAll('FIXABLE', 'fixed');
    if (out !== text) fs.writeFileSync(f, out);
    continue;
  }
  if (text.includes('LINT_ERROR')) { console.error(f + ' lint/stub/error: LINT_ERROR found'); errors++; }
  if (text.includes('LINT_WARN')) console.error(f + ' lint/stub/warning: LINT_WARN found');
}
process.exit(errors ? 1 : 0);
})();
`;

export const git = (dir, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();

// Writes the stub Biome (and its package.json at `version`) into `dir`'s node_modules.
export function installStub(dir, version = '2.6.8') {
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', '@biomejs', 'biome'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '.bin', 'biome'), STUB);
  chmodSync(join(dir, 'node_modules', '.bin', 'biome'), 0o755);
  writeFileSync(
    join(dir, 'node_modules', '@biomejs', 'biome', 'package.json'),
    JSON.stringify({ name: '@biomejs/biome', version }),
  );
}

// A Nrvo-like repo (origin nrvo-ai/nrvo) on branch feat/x; `biome: false` leaves node_modules out.
export function nrvoRepo({
  biome = true,
  version = '2.6.8',
  biomeJson = '{}\n',
  origin = 'https://github.com/nrvo-ai/nrvo.git',
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nrvo-biome-'));
  mkdirSync(join(dir, 'apps', 'autologger', 'server', 'src', 'db'), { recursive: true });
  writeFileSync(join(dir, 'apps', 'autologger', 'server', 'src', 'db', 'schema.ts'), '');
  writeFileSync(join(dir, 'biome.json'), biomeJson);
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({ packages: { 'node_modules/@biomejs/biome': { version } } }),
  );
  writeFileSync(join(dir, 'a.mjs'), 'export const a = 1;\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'switch', '-q', '-c', 'feat/x');
  if (biome) installStub(dir, version);
  return dir;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(nrvoRepo({ biome: !process.argv.includes('--no-biome') }));
}
