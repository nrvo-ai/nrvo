#!/usr/bin/env node
// Mechanical checks for the repo's agent and human docs: references that can be proved wrong
// without reading code. Prints one finding per line, `file:line: kind: reference: problem`, and
// exits 1 when it finds any (a summary line goes to stderr either way). Run it from anywhere in
// the repo; file arguments are relative to where you run it:
//
//   node plugins/nrvo-dev/scripts/check-refs.mjs [files…]
//
// With no files it checks every CLAUDE.md, README.md, ARCHITECTURE.md, docs/**/*.md,
// apps/*/docs/**/*.md, the recipes (packages/*/recipes, apps/*/*/recipes, docs/developers/recipes) and the plugins' skills, agents, references and SECURITY.md (not their
// evals). Checks:
//   path    a repo path (apps/…, packages/…, plugins/…, docs/…, .github/…) that doesn't exist
//   link    a relative Markdown link (not a URL, `#anchor` or `/site` path) that doesn't resolve;
//           links inside fenced code blocks are skipped (paths there are still checked)
//   skill   a `<plugin>:<name>` reference to one of this repo's plugins with no such skill/agent
//   npm     `-w <ws>` / `--workspace[=] <ws>` naming no workspace, or `npm run <script> -w <ws>`
//           with no such script
// Skipped: docs/superpowers/ (design history that names future or deleted paths); placeholders (<name>, *, {a,b}, …); build output (dist/, node_modules/); lines that say
// the path is old ("was", "pre-move", "renamed from", "used to", "formerly", ~~struck~~); the first column of a table whose
// header starts with "Was"; paths that exist relative to the file's own folder or that git ignores
// on purpose (local data); and paths a file
// allows on purpose with a comment `<!-- check-refs: allow apps/server apps/web -->` (examples of
// an old layout).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
// NUL-separated, so unusual file names aren't quoted.
const gitList = (...args) =>
  execFileSync('git', [...args, '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
const root = git('rev-parse', '--show-toplevel');
// File arguments are relative to where the command runs; everything after this is repo-relative.
const argFiles = process.argv.slice(2).map((f) => relative(root, resolve(f)));
process.chdir(root);

const defaultFiles = () =>
  gitList('ls-files', '*.md')
    .filter(
      (f) =>
        /(^|\/)(CLAUDE|README|ARCHITECTURE|SECURITY)\.md$/.test(f) ||
        f.startsWith('docs/') ||
        /^apps\/[^/]+\/docs\//.test(f) ||
        /^(packages|apps)\/[^/]+(\/[^/]+)?\/recipes\//.test(f) ||
        /^docs\/developers\/recipes\//.test(f) ||
        (/^plugins\/[^/]+\/(skills|agents|references)\//.test(f) && !f.includes('/evals/')),
    )
    .filter((f) => !f.includes('node_modules/') && !f.startsWith('docs/superpowers/'));

// What exists = what git tracks or would track (new files not yet added count; ignored folders
// such as an old node_modules don't), so a leftover folder on disk doesn't hide a missing path,
// and CI and a laptop agree.
const tracked = new Set();
for (const f of gitList('ls-files', '-co', '--exclude-standard')) {
  const parts = f.split('/');
  for (let i = 1; i <= parts.length; i++) tracked.add(parts.slice(0, i).join('/'));
}
const exists = (p) => tracked.has(normalize(p).replace(/\/$/, ''));

const files = argFiles.length ? argFiles : defaultFiles();

// Workspaces: name → scripts.
const workspaces = new Map();
for (const pj of gitList('ls-files', '*package.json')) {
  if (pj.includes('node_modules/')) continue;
  try {
    const p = JSON.parse(readFileSync(pj, 'utf8'));
    if (p.name) workspaces.set(p.name, new Set(Object.keys(p.scripts ?? {})));
  } catch {}
}

const PLUGINS = new Set(
  gitList('ls-files', 'plugins/*/.claude-plugin/plugin.json').map((f) => f.split('/')[1]),
);
const pluginHas = (plugin, name) =>
  exists(`plugins/${plugin}/skills/${name}/SKILL.md`) ||
  exists(`plugins/${plugin}/agents/${name}.md`);

const PATH_RE =
  /(?<![\w./-])((?:apps|packages|plugins|docs|\.github|\.claude-plugin)\/[A-Za-z0-9_.@/-]*[A-Za-z0-9_/])/g;
const PLACEHOLDER = /[<>*{}…]|\.\.\.|XXX/;
const HISTORICAL = /\b(was|were|pre-move|renamed from|used to|old path|formerly)\b|~~/i;
// Any link target that isn't a URL (scheme:), an anchor (#…) or a site path (/…).
// Wiki citation examples (`(@doc:…)`, `(@<sessionId>:…)`) and placeholders aren't file links.
const LINK_RE = /\]\((?![a-z][\w+.-]*:|[#/@<…])([^)#\s]+)/gi;
const SKILL_RE = /(?<![\w/@.-])([a-z][\w-]*):([a-z][\w-]*)\b/g;
const NPM_W_RE =
  /npm (?:run (?:-w\s+\S+\s+|--workspace[=\s]\S+\s+)?([\w:.-]+)|test|ci|install)?[^`\n]*?(?:-w\s+|--workspace[=\s])(@?[\w./-]+)/g;

// A path git ignores on purpose (local data, caches) is a real place even when it isn't there.
const ignored = (p) => {
  try {
    // `p/x` too: a `data/` rule only matches a folder, which may not exist here.
    execFileSync('git', ['check-ignore', '--no-index', p, `${p}/x`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const existsFor = (file, p) =>
  exists(p) ||
  ignored(p) ||
  exists(join(dirname(file), p)) ||
  // `.claude-plugin/plugin.json` in a plugin-tree diagram means any plugin's.
  (p.startsWith('.claude-plugin/') && [...PLUGINS].some((pl) => exists(`plugins/${pl}/${p}`)));

const findings = [];
const report = (file, line, kind, ref, problem) =>
  findings.push(`${file}:${line}: ${kind}: ${ref}: ${problem}`);

for (const file of files) {
  if (!existsSync(file)) {
    report(file, 0, 'file', file, 'no such file');
    continue;
  }
  const body = readFileSync(file, 'utf8');
  const allowed = [...body.matchAll(/<!--\s*check-refs:\s*allow\s+([^>]*?)\s*-->/g)].flatMap((m) =>
    m[1].split(/\s+/),
  );
  const lines = body.split('\n');
  let fenced = false;
  let wasTable = false;
  lines.forEach((text, i) => {
    const n = i + 1;
    if (/^\s*```/.test(text)) fenced = !fenced;
    if (!text.startsWith('|')) wasTable = false;
    else if (/^\|\s*Was\b/i.test(text)) wasTable = true;
    // In a "Was | Now" table only the first cell is history.
    const checked = wasTable ? text.split('|').slice(2).join('|') : text;
    const historical = HISTORICAL.test(text);

    for (const m of checked.matchAll(PATH_RE)) {
      let p = m[1];
      const tail = checked.slice(m.index + m[1].length);
      if (PLACEHOLDER.test(p) || /^[-.]?[<*{]/.test(tail) || historical) continue;
      if (/(^|\/)(dist|node_modules)(\/|$)/.test(p)) continue;
      if (allowed.some((a) => p === a || p.startsWith(`${a}/`))) continue;
      if (p.endsWith('/')) p = p.slice(0, -1);
      if (!existsFor(file, p)) report(file, n, 'path', p, 'does not exist');
    }

    if (!fenced)
      for (const m of text.matchAll(LINK_RE)) {
        const target = normalize(join(dirname(file), m[1]));
        if (PLACEHOLDER.test(m[1])) continue;
        if (!exists(target)) report(file, n, 'link', m[1], `resolves to ${target}, missing`);
      }

    for (const m of checked.matchAll(SKILL_RE)) {
      const [, plugin, name] = m;
      if (!PLUGINS.has(plugin) || historical) continue;
      if (checked.slice(Math.max(0, m.index - 2), m.index) === '$(') continue; // Companion variable
      if (!pluginHas(plugin, name))
        report(file, n, 'skill', `${plugin}:${name}`, 'no such skill or agent');
    }

    for (const m of checked.matchAll(NPM_W_RE)) {
      const [, script, ws] = m;
      const after = checked.slice(m.index + m[0].length);
      if (PLACEHOLDER.test(ws) || /^[<*{]/.test(after)) continue;
      // A workspace can be named by package name or by folder.
      const byPath = exists(join(ws, 'package.json'))
        ? JSON.parse(readFileSync(join(ws, 'package.json'), 'utf8')).name
        : null;
      const scripts = workspaces.get(ws) ?? workspaces.get(byPath);
      if (!scripts) report(file, n, 'npm', `-w ${ws}`, 'no such workspace');
      else if (script && !PLACEHOLDER.test(script) && !scripts.has(script))
        report(file, n, 'npm', `npm run ${script} -w ${ws}`, `no script "${script}"`);
    }
  });
}

for (const f of findings) console.log(f);
console.error(`${files.length} files checked, ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
