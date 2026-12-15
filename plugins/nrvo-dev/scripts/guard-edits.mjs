#!/usr/bin/env node
// PreToolUse guard for Nrvo checkouts. Blocks edits that break project rules:
//   - generated Drizzle migrations: the `out` folder of every drizzle.config.* in the repo
//     (apps/autologger/server/drizzle, apps/study/server/drizzle, packages/documents/drizzle, …) — change
//     the schema and regenerate. A hand-written custom migration (`generate --custom`) is allowed.
//   - real env files (.env, .env.*, except .env.example) — they hold secrets
//   - generated plugins: plugins/<name>/ when it holds a GENERATED.md, and
//     .claude-plugin/marketplace.json — edit packages/skills/ and run npm run build -w @nrvo/skills
//   - edits by the code-editing agents (nrvo-dev's react-expert, ui-designer) while the
//     checkout is on its default branch — they must `git switch -c <branch>` first
// Only acts inside a Nrvo checkout (a dir with apps/autologger/server/src/db/schema.ts above
// the file; apps/server/src/db/schema.ts in checkouts from before the apps/autologger move).
// Exit 2 blocks the tool call; stderr is shown to Claude as the reason.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let filePath;
let agentType;
try {
  const input = JSON.parse(raw);
  filePath = input?.tool_input?.file_path ?? input?.tool_input?.notebook_path;
  agentType = input?.agent_type;
} catch {
  process.exit(0);
}
if (!filePath) process.exit(0);
filePath = resolve(filePath);

function findRepoRoot(start) {
  let dir = start;
  for (;;) {
    if (
      existsSync(join(dir, 'apps', 'autologger', 'server', 'src', 'db', 'schema.ts')) ||
      existsSync(join(dir, 'apps', 'server', 'src', 'db', 'schema.ts'))
    )
      return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const root = findRepoRoot(dirname(filePath));
if (!root) process.exit(0);
const toPosix = (p) => p.split(sep).join('/');
const rel = toPosix(relative(root, filePath));
const name = basename(filePath);
const inside = (dir, path) => {
  const r = relative(dir, path);
  return r !== '' && !r.startsWith('..') && !r.startsWith(sep) && !/^[A-Za-z]:/.test(r);
};

// Find the drizzle config whose output folder holds this file: walk up from the file to the repo
// root, and at each level read any drizzle.config.* for its `out` (default ./drizzle).
const CONFIG_NAMES = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs', 'json'].map(
  (e) => `drizzle.config.${e}`,
);
function migrationFolder() {
  let dir = dirname(filePath);
  for (;;) {
    for (const cfgName of CONFIG_NAMES) {
      const cfg = join(dir, cfgName);
      if (!existsSync(cfg)) continue;
      let out = './drizzle';
      try {
        const m = readFileSync(cfg, 'utf8').match(/["']?\bout["']?\s*:\s*["'`]([^"'`]+)["'`]/);
        if (m) out = m[1];
      } catch {}
      const outDir = resolve(dir, out);
      if (inside(outDir, filePath)) return { configDir: dir, outDir };
    }
    if (dir === root) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// drizzle-kit `generate --custom` creates a migration whose SQL is written by hand (data
// migrations). Allow editing such a file — a top-level `.sql` that already starts with drizzle's
// custom placeholder — but never meta/** or generated migrations.
const CUSTOM_MARK = '-- Custom SQL migration file';
function isCustomMigration(outDir) {
  if (dirname(filePath) !== outDir || !name.endsWith('.sql') || !existsSync(filePath)) return false;
  try {
    return readFileSync(filePath, 'utf8').trimStart().startsWith(CUSTOM_MARK);
  } catch {
    return false;
  }
}

const migrations = migrationFolder();
if (migrations && !isCustomMigration(migrations.outDir)) {
  const where = toPosix(relative(root, migrations.configDir)) || '.';
  console.error(
    `${rel} is a generated migration. Edit the schema file its drizzle config lists ` +
      `(${where}/drizzle.config.*) and run \`npx drizzle-kit generate --name <change>\` in ${where} ` +
      'instead (see docs/developers/recipes/schema-change.md). For a data migration, `generate --custom` creates a ' +
      'file you may edit.',
  );
  process.exit(2);
}

// Plugins and the marketplace file are generated from packages/skills (@nrvo/skills).
const generated = rel.match(/^plugins\/([^/]+)\/(.+)$/);
const note = generated && join(root, 'plugins', generated[1], 'GENERATED.md');
if (note && existsSync(note)) {
  const [, pluginDir, inner] = generated;
  let source = 'packages/skills/<source>/';
  try {
    source = readFileSync(note, 'utf8').match(/packages\/skills\/[^/\s]+\//)?.[0] ?? source;
  } catch {}
  const shared = `packages/skills/shared/${inner}`;
  const from = existsSync(join(root, shared)) ? shared : `${source}${inner}`;
  console.error(
    `${rel} is generated (plugins/${pluginDir}/GENERATED.md). Edit ${from} instead, then run ` +
      '`npm run build -w @nrvo/skills` and commit both.',
  );
  process.exit(2);
}
if (rel === '.claude-plugin/marketplace.json') {
  console.error(
    '.claude-plugin/marketplace.json is generated: versions and descriptions come from each ' +
      "plugin's packages/skills/<source>/.claude-plugin/plugin.json, the rest from " +
      'packages/skills/plugins.json. Edit those, then run `npm run build -w @nrvo/skills`.',
  );
  process.exit(2);
}

if ((name === '.env' || name.startsWith('.env.')) && name !== '.env.example') {
  console.error(
    `${rel} holds local secrets and is not edited by agents. Tell the user which variable to set ` +
      '(document new variables in .env.example).',
  );
  process.exit(2);
}

// Agents that edit code in the user's checkout must work on a branch, never the default branch.
// agent_type is the plugin-qualified name ("nrvo-dev:react-expert"); accept the bare name too.
const BRANCHING_AGENTS = new Set(['react-expert', 'ui-designer']);
const [agentPlugin, agentName] =
  typeof agentType === 'string' && agentType.includes(':')
    ? agentType.split(':', 2)
    : [undefined, agentType];
if (BRANCHING_AGENTS.has(agentName) && (agentPlugin === undefined || agentPlugin === 'nrvo-dev')) {
  const git = (...args) => {
    try {
      return execFileSync('git', ['-C', root, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return '';
    }
  };
  const branch = git('symbolic-ref', '--quiet', '--short', 'HEAD');
  const originHead = git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD');
  const defaults = new Set(originHead ? [originHead.replace(/^origin\//, '')] : ['main', 'master']);
  if (branch && defaults.has(branch)) {
    console.error(
      `This checkout is on its default branch (${branch}). Before editing, create a branch with ` +
        '`git switch -c <prefix>/<short-topic>` (e.g. react/session-perf, design/<screen>); it keeps ' +
        'any uncommitted changes. Mention the branch in your report.',
    );
    process.exit(2);
  }
}

process.exit(0);
