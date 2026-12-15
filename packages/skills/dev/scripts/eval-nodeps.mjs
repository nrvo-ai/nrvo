#!/usr/bin/env node
// Runs `claude plugin eval` on a temporary copy of this plugin with `dependencies: []`. The eval
// sandbox cannot install marketplace dependencies, and a plugin with an unsatisfied dependency
// does not load (0 skills). Every argument is passed on to `claude plugin eval <copy> …`, except
// `--no-isolation`: it removes `isolation: worktree` from the copy's agents, because the eval
// harness refuses to create agent worktrees (a case then makes the worktree in its scaffold).
//
//   node plugins/nrvo-dev/scripts/eval-nodeps.mjs --case <glob> --scaffold -j 8 --judge-model sonnet

import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const noIsolation = args.includes('--no-isolation');
const passed = args.filter((a) => a !== '--no-isolation');
const tmp = mkdtempSync(join(tmpdir(), 'nrvo-dev-eval-'));
const copy = join(tmp, 'nrvo-dev');
let code = 1;
try {
  cpSync(pluginDir, copy, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|results)$/.test(src),
  });
  const manifest = join(copy, '.claude-plugin', 'plugin.json');
  const json = JSON.parse(readFileSync(manifest, 'utf8'));
  json.dependencies = [];
  writeFileSync(manifest, `${JSON.stringify(json, null, 2)}\n`);
  if (noIsolation)
    for (const f of readdirSync(join(copy, 'agents')).filter((n) => n.endsWith('.md'))) {
      const file = join(copy, 'agents', f);
      const text = readFileSync(file, 'utf8');
      const fm = /^---\n([\s\S]*?)\n---\n/.exec(text); // the frontmatter only
      if (fm)
        writeFileSync(
          file,
          `---\n${fm[1].replace(/^isolation: worktree$\n?/m, '')}\n---\n${text.slice(fm[0].length)}`,
        );
    }
  code = await new Promise((resolve) => {
    const child = spawn('claude', ['plugin', 'eval', copy, ...passed], {
      stdio: 'inherit',
    });
    child.on('error', (e) => {
      console.error(`eval-nodeps: ${e.message}`);
      resolve(1);
    });
    child.on('close', (c, signal) => resolve(c ?? (signal ? 1 : 0)));
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
