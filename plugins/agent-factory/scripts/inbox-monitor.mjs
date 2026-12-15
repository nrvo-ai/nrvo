// The `factory-inbox` monitor: long-polls Factory's inbox and prints one line per new message,
// so an idle orchestrator or lead session wakes without spending model turns.
// Usage: node inbox-monitor.mjs <CLAUDE_PLUGIN_DATA>
//
// It reads the session's state file and the saved credentials again on every turn: the state
// file can appear after the session started (the first /agent-factory:orchestrate in a folder),
// the credentials can land after the monitor starts (the SessionStart hook races it), and a
// re-registration changes the id and key. Without both it stays silent and looks again every
// 10 seconds. A lead file counts only in the lead's own session, whose environment has
// AGENT_FACTORY_LEAD=1 (set by the launcher): a person's own `claude` in a lead folder never acts
// as the lead.

import { pathToFileURL } from 'node:url';
import { agentRef, loadCredentials, readAgent } from './lib/agent.mjs';
import { reconcileNeeded } from './lib/reconcile-check.mjs';
import { FactoryError, rpc } from './lib/rpc.mjs';

const WAIT_SEC = 55;
const HEARTBEAT_MS = 60_000;
const NUDGE_MS = 10 * 60_000;
const RECONCILE_MS = 30 * 60_000;
const BACKOFF_START_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const WARN_AFTER_FAILURES = 3;
// inbox.wait returns at once while any message is unacked, so pause between such replies.
const BUSY_PAUSE_MS = 15_000;
// How often to look again for a state file or credentials that aren't there (yet).
const IDLE_POLL_MS = 10_000;

export const REPLACED_LINE =
  'factory: orchestrator replaced or retired; run /agent-factory:orchestrate';

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function messageLine(m) {
  return `factory: ${m.kind} on ${m.repoFullName}#${m.number} (card ${m.cardId}, message ${m.id}). Read it, then acknowledge it.`;
}

// Resolves 'parked' when Factory no longer knows this lead, and 'aborted' when `signal` fires.
// Otherwise it never returns. `env` is the session's environment (for AGENT_FACTORY_LEAD); `exec`
// runs tmux for the reconcile check.
export async function runMonitor({
  cwd,
  dataDir,
  out,
  now = Date.now,
  sleep = realSleep,
  rpcImpl = rpc,
  signal,
  env = process.env,
  exec,
}) {
  const leadSession = env.AGENT_FACTORY_LEAD === '1';
  let identity = null;
  let printedAt;
  let lastHeartbeat;
  let nextReconcile;
  let failures;
  let backoff;
  let replaced;

  while (!signal?.aborted) {
    const agent = readAgent(cwd);
    const creds = dataDir ? loadCredentials(dataDir) : null;
    if (!agent || !creds || (agent.role === 'lead' && !leadSession)) {
      await sleep(IDLE_POLL_MS);
      continue;
    }
    const id = `${agent.role}\n${agent.id}\n${agent.key}`;
    if (id !== identity) {
      identity = id;
      printedAt = new Map(); // message id -> when its line was last printed
      lastHeartbeat = -Infinity;
      nextReconcile = now() + RECONCILE_MS;
      failures = 0;
      backoff = BACKOFF_START_MS;
      replaced = false;
    }
    // A replaced orchestrator's key is dead: wait for the state file to change.
    if (replaced) {
      await sleep(IDLE_POLL_MS);
      continue;
    }
    const isLead = agent.role === 'lead';

    if (!isLead && now() >= nextReconcile) {
      nextReconcile = now() + RECONCILE_MS;
      const check = {
        orchestratorDir: cwd,
        orc: agent.data,
        creds,
        rpcImpl,
        now: now(),
        ...(exec ? { exec } : {}),
      };
      if (await reconcileNeeded(check)) out('factory: reconcile tick');
    }
    try {
      if (now() - lastHeartbeat >= HEARTBEAT_MS) {
        try {
          if (isLead)
            await rpcImpl(
              creds,
              'leads.heartbeat',
              { lead: { leadId: agent.id, key: agent.key } },
              { signal },
            );
          else
            await rpcImpl(
              creds,
              'orchestrator.heartbeat',
              { orchestratorId: agent.id, key: agent.key },
              { signal },
            );
        } catch (e) {
          if (e?.code === 'not_found' && !signal?.aborted) {
            if (isLead) {
              out('factory: lead parked');
              return 'parked';
            }
            out(REPLACED_LINE);
            replaced = true;
            continue;
          }
          throw e;
        }
        lastHeartbeat = now();
      }

      const messages = await rpcImpl(
        creds,
        'inbox.wait',
        { agent: agentRef(agent), waitSec: WAIT_SEC },
        { signal },
      );
      failures = 0;
      backoff = BACKOFF_START_MS;

      const list = Array.isArray(messages) ? messages : [];
      const t = now();
      for (const [mid, at] of printedAt) if (t - at >= NUDGE_MS) printedAt.delete(mid);
      for (const m of list) {
        if (!m || typeof m !== 'object' || typeof m.id !== 'string') continue;
        if (printedAt.has(m.id)) continue;
        out(messageLine(m));
        printedAt.set(m.id, t);
      }
      // An empty reply means the long poll timed out: go straight round.
      if (list.length) await sleep(BUSY_PAUSE_MS);
    } catch (e) {
      if (signal?.aborted) break;
      failures += 1;
      const code = e instanceof FactoryError ? e.code : 'error';
      if (failures === WARN_AFTER_FAILURES)
        out(`factory: cannot reach Factory (${code}), retrying`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }
  return 'aborted';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Only a parked lead returns; the stream then ends, as the lead's session is closing.
  await runMonitor({
    cwd: process.cwd(),
    dataDir: process.argv[2],
    out: (line) => console.log(line),
  });
  process.exit(0);
}
