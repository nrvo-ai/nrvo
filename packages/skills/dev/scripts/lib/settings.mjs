// Settings files for nrvo-dev worktree stacks: `.claude/nrvo-dev.local.md` in the main checkout
// and in each worktree. YAML frontmatter plus a Markdown body.
//
// The YAML here is a minimal subset (no dependency): `key: scalar`, one level of nested block
// maps (two-space indent), inline maps `{ a: 1, b: 2 }` and inline lists `[a, b]`. Scalars are
// numbers, true/false, null, or strings (quote with "..." when they contain `:`, `,`, `#`, braces
// or brackets). Block lists, multi-line strings, anchors and deeper nesting are not supported.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const FILE = 'nrvo-dev.local.md';

// An `apps:` block in older settings files (the user's container names and S3 credentials) is
// ignored: worktree stacks run their own containers.
const DEFAULTS = {
  port_range: '20000-20999',
  fixture_ref: 'origin/main',
  max_parallel_features: 3,
  review: { plan: true, end: true, max_fix_rounds: 2 },
  stt: 'http://localhost:8090',
  embed: 'http://localhost:11434/v1',
};

function scalar(raw) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) return JSON.parse(s);
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
    return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

// Walks `s` calling fn(ch, i) for each character outside quotes at bracket depth 0 ({}, []).
// Double quotes honour backslash escapes; single quotes only open after a non-word character.
// fn may return true to stop; the walk returns that index (else -1).
function scanTop(s, fn) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || (ch === "'" && (i === 0 || !/\w/.test(s[i - 1])))) quote = ch;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (depth === 0 && fn(ch, i)) return i;
  }
  return -1;
}

// Splits on top-level commas.
function splitTop(s) {
  const out = [];
  let from = 0;
  scanTop(s, (ch, i) => {
    if (ch === ',') {
      out.push(s.slice(from, i));
      from = i + 1;
    }
    return false;
  });
  if (s.slice(from).trim() !== '') out.push(s.slice(from));
  return out;
}

// Index of the first top-level `:` that ends a key (followed by a space or the end), else -1.
function colon(s) {
  return scanTop(s, (ch, i) => ch === ':' && (i === s.length - 1 || s[i + 1] === ' '));
}

function value(raw) {
  const s = raw.trim();
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    for (const part of splitTop(s.slice(1, -1))) {
      const i = colon(part);
      if (i < 0) throw new Error(`bad inline map entry: ${part}`);
      obj[scalar(part.slice(0, i))] = value(part.slice(i + 1));
    }
    return obj;
  }
  if (s.startsWith('[') && s.endsWith(']')) return splitTop(s.slice(1, -1)).map(value);
  return scalar(s);
}

function parseYaml(text) {
  const data = {};
  let current = null; // the open one-level block map
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indented = /^\s+/.test(line);
    const i = colon(line.trim());
    if (i < 0) throw new Error(`bad settings line: ${line}`);
    const t = line.trim();
    const key = scalar(t.slice(0, i));
    const rest = t.slice(i + 1);
    if (indented) {
      if (!current) throw new Error(`unexpected indent: ${line}`);
      if (rest.trim() === '') throw new Error(`nesting deeper than one level: ${line}`);
      current[key] = value(rest);
    } else if (rest.trim() === '') {
      current = {};
      data[key] = current;
    } else {
      current = null;
      data[key] = value(rest);
    }
  }
  return data;
}

const PLAIN = /^[A-Za-z0-9_./@%+=-][A-Za-z0-9_./@%+= -]*$/;

function fmtScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  const reserved = /^(true|false|null|~|-?\d+(\.\d+)?)$/.test(s);
  return PLAIN.test(s) && !reserved && s === s.trim() ? s : JSON.stringify(s);
}

function fmtInline(v) {
  if (Array.isArray(v)) return `[${v.map(fmtInline).join(', ')}]`;
  if (v && typeof v === 'object') {
    const parts = Object.entries(v).map(([k, x]) => `${fmtScalar(k)}: ${fmtInline(x)}`);
    return parts.length ? `{ ${parts.join(', ')} }` : '{}';
  }
  return fmtScalar(v);
}

function dumpYaml(data) {
  const lines = [];
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0) {
      lines.push(`${fmtScalar(k)}:`);
      for (const [k2, v2] of Object.entries(v)) lines.push(`  ${fmtScalar(k2)}: ${fmtInline(v2)}`);
    } else lines.push(`${fmtScalar(k)}: ${fmtInline(v)}`);
  }
  return lines.join('\n');
}

export function readSettings(file) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text };
  return { data: parseYaml(m[1]), body: m[2] };
}

export function writeSettings(file, data, body = '') {
  mkdirSync(dirname(file), { recursive: true });
  const text = `---\n${dumpYaml(data)}\n---\n${body}`;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function mainSettings(repoRoot) {
  const file = join(repoRoot, '.claude', FILE);
  const existing = readSettings(file);
  if (existing) return existing.data;
  writeSettings(file, DEFAULTS);
  return structuredClone(DEFAULTS);
}

export function worktreeSettingsPath(worktree) {
  return join(worktree, '.claude', FILE);
}

export function repoRootOf(dir) {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const top = resolve(git('rev-parse', '--show-toplevel'));
  let common = git('rev-parse', '--git-common-dir');
  if (!isAbsolute(common)) common = resolve(dir, common);
  const root = dirname(resolve(common)); // <root>/.git
  const isWorktree = root !== top;
  return { root, isWorktree, worktreeName: isWorktree ? basename(top) : null };
}

// $CLAUDE_PLUGIN_DATA is set in hook environments, but not in a skill's Bash tool (the path is
// substituted into the SKILL.md text instead), so callers can pass it as `override` (--data-dir).
export function dataDir(override) {
  const dir = override || process.env.CLAUDE_PLUGIN_DATA;
  if (!dir) throw new Error('CLAUDE_PLUGIN_DATA is not set: run this through the nrvo-dev plugin');
  return dir;
}
