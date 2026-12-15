// The repo's own Factory settings: `<repoRoot>/.claude/agent-factory.md` (YAML frontmatter, then a
// Markdown body). Fields: test, setup, teardown, qa, web_paths, reviewers: {plan, end},
// risky_paths, follow_ups, allowed_domains, commit_style.

import { join } from 'node:path';
import { readSettings } from './settings.mjs';

// { ...frontmatter fields, body }, or null when the file is missing or malformed. Never throws.
export function readRepoFile(repoRoot) {
  try {
    const s = readSettings(join(repoRoot, '.claude', 'agent-factory.md'));
    return s ? { ...s.data, body: s.body } : null;
  } catch {
    return null;
  }
}
