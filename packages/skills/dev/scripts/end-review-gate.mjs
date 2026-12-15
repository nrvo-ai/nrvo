#!/usr/bin/env node
// SubagentStop gate: a `feature-lead` agent may not stop while its branch has commits after its
// end review (`end_reviewed` in the worktree settings, or the merge-base with origin/main when it
// never ran one). Only ever acts on feature-lead; every other agent, missing or unreadable input
// and non-git dirs exit 0 silently.
//
// The worktree is the hook payload's `cwd` (the agent's own worktree, verified with a real
// SubagentStop payload). Block = JSON `{"decision":"block","reason":…}` on stdout, exit 0.
// Loop guard: `gate_blocks` in the worktree settings; at 2 the agent may stop, with status
// `blocked`. A pass resets it to 0.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readSettings, repoRootOf, worktreeSettingsPath, writeSettings } from './lib/settings.mjs';

const MAX_BLOCKS = 2;
const REASON =
  'Commits after the end review: run the end review (feature-lead step 7), or, if you are genuinely blocked, set `status: blocked` and stop.';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

try {
  const input = JSON.parse(raw);
  if (!['feature-lead', 'nrvo-dev:feature-lead'].includes(input?.agent_type)) process.exit(0);
  if (typeof input.cwd !== 'string' || !existsSync(input.cwd)) process.exit(0);

  const git = (...args) =>
    execFileSync('git', ['-C', input.cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();

  // only a linked worktree has its own settings file; never touch the main checkout's
  if (!repoRootOf(input.cwd).isWorktree) process.exit(0);
  const worktree = git('rev-parse', '--show-toplevel');
  const file = worktreeSettingsPath(worktree);
  const settings = readSettings(file);
  if (!settings) process.exit(0);

  let base = settings.data.end_reviewed || null;
  if (!base) {
    for (const ref of ['origin/main', 'main']) {
      try {
        base = git('merge-base', ref, 'HEAD');
        break;
      } catch {}
    }
  }
  if (!base) process.exit(0);
  let unreviewed;
  try {
    unreviewed = git('rev-list', `${base}..HEAD`);
  } catch {
    process.exit(0);
  }

  const blocks = Number(settings.data.gate_blocks) || 0;
  if (!unreviewed) {
    if (blocks !== 0) writeSettings(file, { ...settings.data, gate_blocks: 0 }, settings.body);
    process.exit(0);
  }
  if (blocks >= MAX_BLOCKS) {
    writeSettings(file, { ...settings.data, status: 'blocked' }, settings.body);
    process.exit(0);
  }
  writeSettings(file, { ...settings.data, gate_blocks: blocks + 1 }, settings.body);
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason: REASON })}\n`);
} catch {
  process.exit(0);
}
