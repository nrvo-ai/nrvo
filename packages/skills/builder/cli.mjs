// node builder/cli.mjs build|check — writes or compares the generated plugins and marketplace.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFiles, diffFiles, readConfig, writeFiles } from './build.mjs';

const skillsDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(skillsDir, '..', '..');
const command = process.argv[2];
const names = readConfig(skillsDir).plugins.map((p) => p.name);
const files = buildFiles(skillsDir);

if (command === 'build') {
  writeFiles(repoRoot, files, names);
  console.log(`built ${names.length} plugins and the marketplace (${files.size} files)`);
} else if (command === 'check') {
  const { changed, missing, extra } = diffFiles(repoRoot, files, names);
  const lines = [
    ...changed.map((p) => `changed ${p}`),
    ...missing.map((p) => `missing ${p}`),
    ...extra.map((p) => `extra ${p}`),
  ];
  for (const line of lines) console.log(line);
  if (lines.length) {
    console.error(
      'Generated plugins are out of date: run npm run build -w @nrvo/skills and commit.',
    );
    process.exit(1);
  }
  console.log('generated plugins match packages/skills');
} else {
  console.error('usage: node builder/cli.mjs build|check');
  process.exit(2);
}
