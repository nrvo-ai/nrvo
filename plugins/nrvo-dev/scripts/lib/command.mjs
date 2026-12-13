// Shell-command parsing for check-lint.mjs: find a `git push` or `gh pr create` that really runs
// (not one inside quotes, a heredoc body or a comment) and the directory it runs in.

// The command with quoted spans, heredoc bodies and comments replaced by `x` (same length, so an
// index in the masked string is the same index in the original).
export function mask(cmd) {
  const out = cmd.split('');
  const blank = (from, to) => {
    for (let k = from; k < to; k++) out[k] = 'x';
  };
  const heredocs = [];
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== c) j += c === '"' && cmd[j] === '\\' ? 2 : 1;
      blank(i, Math.min(j + 1, cmd.length));
      i = j + 1;
      continue;
    }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]))) {
      let j = cmd.indexOf('\n', i);
      if (j === -1) j = cmd.length;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      const m = /^<<(-?)\s*(['"]?)([\w.-]+)\2/.exec(cmd.slice(i));
      if (m) {
        heredocs.push({ word: m[3], strip: m[1] === '-' });
        blank(i, i + m[0].length);
        i += m[0].length;
        continue;
      }
    }
    if (c === '\n' && heredocs.length) {
      let j = i + 1;
      while (heredocs.length && j <= cmd.length) {
        let end = cmd.indexOf('\n', j);
        if (end === -1) end = cmd.length;
        const line = cmd.slice(j, end);
        const done = (heredocs[0].strip ? line.replace(/^\t+/, '') : line) === heredocs[0].word;
        blank(j, end);
        j = end + 1;
        if (done) heredocs.shift();
        if (end === cmd.length) break;
      }
      i = j - 1;
    }
    i++;
  }
  return out.join('');
}

const unquote = (s) => s.replace(/^(["'])(.*)\1$/s, '$2');
const START = String.raw`(?:^|[;&|(\n])\s*(?:[A-Za-z_]\w*=\S*\s+)*`;

// The first `git push` or `gh pr create` that starts a command: { index, dir } or null.
export function findTarget(command) {
  const masked = mask(command);
  const re = new RegExp(`${START}(git|gh)(?=\\s|$)`, 'g');
  for (const m of masked.matchAll(re)) {
    const at = m.index + m[0].length - m[1].length;
    const end = masked.slice(at).search(/[;&|\n)]/);
    const seg = end === -1 ? [at, masked.length] : [at, at + end];
    const words = [...masked.slice(seg[0], seg[1]).matchAll(/\S+/g)].map((w) =>
      unquote(command.slice(seg[0] + w.index, seg[0] + w.index + w[0].length)),
    );
    if (m[1] === 'gh') {
      if (words[1] === 'pr' && words[2] === 'create') return { index: at, dir: null };
      continue;
    }
    let k = 1;
    let dir = null;
    while (k < words.length && words[k].startsWith('-')) {
      if (words[k] === '-C') dir = words[++k] ?? null;
      else if (words[k] === '-c') k++;
      k++;
    }
    if (words[k] !== 'push') continue;
    const rest = words.slice(k + 1);
    if (rest.some((w) => /^(--dry-run|-n|--delete|-d)$/.test(w) || /^\+?:\S/.test(w))) return null;
    return { index: at, dir };
  }
  return null;
}

// The directory of the last `cd <dir>` (followed by &&, ; or a newline) before `index`, or null.
export function cdBefore(command, index) {
  const re = new RegExp(`${START}cd\\s+([^\\s;&|]+)\\s*(?=&&|;|\\n)`, 'gd');
  let dir = null;
  for (const m of mask(command).matchAll(re)) {
    if (m.index >= index) break;
    const [from, to] = m.indices[1];
    dir = unquote(command.slice(from, to));
  }
  return dir;
}
