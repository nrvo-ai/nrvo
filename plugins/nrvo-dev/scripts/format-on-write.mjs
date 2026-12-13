#!/usr/bin/env node
// PostToolUse hook (Edit|Write|MultiEdit): in a Nrvo checkout, format the edited file with the
// checkout's own Biome (`biome format --write` only: safe lint fixes such as let → const would
// change code in the middle of a multi-step edit, so they are left to check-lint.mjs and
// `npm run lint`), with cwd = the checkout root so its biome.json applies (ignored folders and
// unknown file types are a no-op). When the file's bytes changed, prints
// {"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"Biome reformatted …"}}
// so Claude reads the file again before its next Edit.
// Acts only on a regular file whose real path is inside the checkout (no symlinks out of it) and
// that git does not ignore, in a checkout lib/biome.mjs trusts (origin nrvo-ai/nrvo, node_modules
// not tracked by git).
// Never blocks: always exits 0, silently on a bad payload, a missing file, a path outside a Nrvo
// checkout, no Biome, or a Biome failure or timeout (3 s; the whole process tree is killed).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import {
  findNrvoRoot,
  GIT_TIMEOUT_MS,
  isNrvoOrigin,
  resolveBiome,
  runBiome,
} from './lib/biome.mjs';

const FLAGS = ['--write', '--files-ignore-unknown=true', '--no-errors-on-unmatched'];

const inside = (dir, path) => {
  const r = relative(dir, path);
  return r !== '' && !r.startsWith('..') && !r.startsWith(sep) && !/^[A-Za-z]:/.test(r);
};

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

try {
  const input = JSON.parse(raw);
  const given = input?.tool_input?.file_path;
  if (typeof given !== 'string' || !given) process.exit(0);
  const file = resolve(typeof input.cwd === 'string' ? input.cwd : process.cwd(), given);
  if (!existsSync(file) || !statSync(file).isFile()) process.exit(0);
  const root = findNrvoRoot(dirname(file));
  if (!root) process.exit(0);
  if (!inside(realpathSync(root), realpathSync(file))) process.exit(0);
  if (!isNrvoOrigin(root)) process.exit(0);
  // check-ignore exits 0 when the file is ignored, 1 when not; anything else (an error) skips too.
  let ignored = true;
  try {
    execFileSync('git', ['-C', root, 'check-ignore', '-q', '--', file], {
      stdio: 'ignore',
      timeout: GIT_TIMEOUT_MS,
    });
  } catch (e) {
    ignored = e?.status !== 1;
  }
  if (ignored) process.exit(0);
  const biome = resolveBiome(root);
  if (!biome?.bin) process.exit(0);

  const before = readFileSync(file);
  await runBiome(biome.bin, ['format', ...FLAGS, '--', file], { cwd: root });
  if (!existsSync(file) || before.equals(readFileSync(file))) process.exit(0);

  const rel = relative(root, file).split(sep).join('/');
  console.log(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: `Biome reformatted ${rel}; Read it again before the next Edit.`,
      },
    }),
  );
} catch {}
process.exit(0);
