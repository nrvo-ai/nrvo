#!/usr/bin/env node
// Stop gate for a lead's own session: a lead may not stop with building or reviewing status while
// its branch has commits after its end review (`end_reviewed` in its state file, else the
// merge-base with origin/<default_branch>, else origin/HEAD). Acts only for role: lead, in the
// lead's own session (AGENT_FACTORY_LEAD=1, set by the launcher: a person's own `claude` in a lead
// folder is never gated); every other session, unreadable input and non-git folders exit 0
// silently. Usage: lead-stop-gate.mjs <CLAUDE_PLUGIN_DATA> (the hook's input on stdin).
//
// Block = JSON `{"decision":"block","reason":...}` on stdout, exit 0. Loop guard: `gate_blocks` in
// the state file. At 2 the lead may stop, with `status: blocked` and the counter back at 0, and
// the card is moved to blocked (`stopped with unreviewed commits`) with the lead's key, best
// effort within a few seconds, so a person sees it on the board. A pass resets it to 0.
//
// A lead that has finished (`status` done, stopped or parked) cannot end its own tmux session: its
// shell is sandboxed away from the tmux socket, and the model cannot type /exit. So when such a
// lead stops, this hook (which runs outside the sandbox) ends the tmux session holding this
// process's pane, `$TMUX_PANE`, but only when that session is the one the lead file names.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { agentRef, loadCredentials, readAgent } from './lib/agent.mjs';
import { rpc } from './lib/rpc.mjs';
import { readSettings, writeSettings } from './lib/settings.mjs';

const MAX_BLOCKS = 2;
const EXIT_STATES = ['done', 'stopped', 'parked'];
const REASON =
  'Commits after the end review: run the end review, or move the card to blocked with cards_move and set status: blocked.';
const BLOCKED_REASON = 'stopped with unreviewed commits';
// Well inside the hook's 10 s timeout.
const MOVE_TIMEOUT_MS = 4000;
const dataDir = process.argv[2];

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

try {
  const input = JSON.parse(raw);
  const cwd = input?.cwd;
  if (typeof cwd !== 'string' || !existsSync(cwd)) process.exit(0);
  const agent = readAgent(cwd);
  if (agent?.role !== 'lead' || process.env.AGENT_FACTORY_LEAD !== '1') process.exit(0);
  if (EXIT_STATES.includes(agent.data.status)) {
    endOwnSession(agent.data.tmux_session);
    process.exit(0);
  }
  if (!['building', 'reviewing'].includes(agent.data.status)) process.exit(0);

  const git = (...args) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();

  let base = agent.data.end_reviewed || null;
  if (!base) {
    const refs = [];
    if (agent.data.default_branch) refs.push(`origin/${agent.data.default_branch}`);
    refs.push('origin/HEAD');
    for (const ref of refs) {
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

  // Re-read just before writing so a concurrent state update is not clobbered.
  const { data, body } = readSettings(agent.file);
  const blocks = Number(data.gate_blocks) || 0;
  if (!unreviewed) {
    if (blocks !== 0) writeSettings(agent.file, { ...data, gate_blocks: 0 }, body);
    process.exit(0);
  }
  if (blocks >= MAX_BLOCKS) {
    writeSettings(agent.file, { ...data, status: 'blocked', gate_blocks: 0 }, body);
    await blockCard(agent);
    process.exit(0);
  }
  writeSettings(agent.file, { ...data, gate_blocks: blocks + 1 }, body);
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason: REASON })}\n`);
} catch {
  process.exit(0);
}

// Moves the lead's card to blocked with its own key. Best effort: never throws, gives up after a
// few seconds.
async function blockCard(agent) {
  try {
    const creds = dataDir ? loadCredentials(dataDir) : null;
    if (!creds || !agent.data.card_id) return;
    await rpc(
      creds,
      'cards.move',
      {
        agent: agentRef(agent),
        cardId: agent.data.card_id,
        lane: 'blocked',
        reason: BLOCKED_REASON,
      },
      { timeoutMs: MOVE_TIMEOUT_MS },
    );
  } catch {
    // The lead's status says blocked; the orchestrator's status shows the rest.
  }
}

// Ends the tmux session of this process's pane when it is `session`. Never throws.
function endOwnSession(session) {
  const pane = process.env.TMUX_PANE;
  if (!pane || typeof session !== 'string' || !/^af-[a-z0-9][a-z0-9-]{0,40}$/.test(session)) return;
  const tmux = (...args) =>
    execFileSync('tmux', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
  try {
    if (tmux('display-message', '-p', '-t', pane, '#{session_name}') !== session) return;
    tmux('kill-session', '-t', pane);
  } catch {
    // No tmux, or the session is already gone.
  }
}
