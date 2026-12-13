#!/usr/bin/env node
// PostToolUse hook (Edit|Write|MultiEdit): in a Nrvo checkout, format the edited file with the
// checkout's own Biome (`biome format --write`, then `biome check --write` for safe fixes only,
// never --unsafe), with cwd = the checkout root so its biome.json applies (ignored folders and
// unknown file types are a no-op). When the file's bytes changed, prints
// {"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"Biome reformatted …"}}
// so Claude reads the file again before its next Edit.
// Never blocks: always exits 0, silently on a bad payload, a missing file, a path outside a Nrvo
// checkout, no Biome, or a Biome failure (lint errors left are check-lint.mjs's job).

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { findNrvoRoot, resolveBiome, runBiome } from './lib/biome.mjs';

const FLAGS = ['--write', '--files-ignore-unknown=true', '--no-errors-on-unmatched'];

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
  const biome = resolveBiome(root);
  if (!biome) process.exit(0);

  const before = readFileSync(file);
  runBiome(biome.bin, ['format', ...FLAGS, file], { cwd: root, timeoutMs: 4000 });
  runBiome(biome.bin, ['check', ...FLAGS, file], { cwd: root, timeoutMs: 4000 });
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
