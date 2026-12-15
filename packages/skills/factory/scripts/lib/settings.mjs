// State files for agent-factory sessions: `.claude/agent-factory.local.md`. YAML frontmatter
// plus a Markdown body. Carried over from nrvo-dev.
//
// The YAML here is a minimal subset (no dependency): `key: scalar`, one level of nested block
// maps (two-space indent), inline maps `{ a: 1, b: 2 }` and inline lists `[a, b]`. Scalars are
// numbers, true/false, null, or strings (quote with "..." when they contain `:`, `,`, `#`, braces
// or brackets). Block lists, multi-line strings, anchors and deeper nesting are not supported.

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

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

// Returns { data, body }, or null when the file is missing. Throws on malformed YAML.
export function readSettings(file) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text };
  return { data: parseYaml(m[1]), body: m[2] };
}

// Writes `file` atomically (temp file, then rename), mode 0600 unless given. The temp file has a
// random name and is created exclusively, so a file or symlink someone else put in the folder is
// never written through: a clash fails instead. The rename replaces `file` itself, even when it
// is a symlink. Nothing is left behind on failure.
export function writeAtomic(file, text, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode, flag: 'wx' });
  try {
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing to clean up.
    }
    throw e;
  }
}

// Atomic and exclusive (see writeAtomic), mode 0600.
export function writeSettings(file, data, body = '') {
  writeAtomic(file, `---\n${dumpYaml(data)}\n---\n${body}`);
}
