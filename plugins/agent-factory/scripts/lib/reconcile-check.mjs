// Whether the orchestrator needs a reconcile, decided without the model, so an idle factory
// spends no turns: the monitor asks every 30 minutes and wakes the orchestrator only on a yes.
// A reconcile is needed when, unless the factory was stopped (`stopped_at`):
//   a) a lead in leads.json has no tmux session while its card's lead is still it, and active
//      (for a card blocked on `trust needed`, only once the person has trusted the folder);
//   b) a card waits in requested (not held) while fewer than max_leads leads run;
//   c) a card has sat in starting with no lead for more than 10 minutes (stranded).

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { clonesDirOf, ensureCloneTrust } from '../launch-lead.mjs';
import { readLead, readLeadsIndex } from './leads-index.mjs';
import { rpc } from './rpc.mjs';

const STRANDED_MS = 10 * 60_000;
const DEFAULT_MAX_LEADS = 3;

const execFileP = promisify(execFile);
const defaultExec = (cmd, args) => execFileP(cmd, args, { encoding: 'utf8' });

async function tmuxAlive(exec, session) {
  try {
    await exec('tmux', ['has-session', '-t', `=${session}`]);
    return true;
  } catch {
    return false;
  }
}

// orc: the orchestrator's state-file fields. Returns a short reason, or null when nothing needs
// doing. Factory errors count as "nothing found": the monitor reports Factory being down itself.
// skip(leadDir) true: a lead the caller holds back for now (crashed twice, relaunch failing).
export async function reconcileNeeded({
  orchestratorDir,
  orc,
  creds,
  rpcImpl = rpc,
  exec = defaultExec,
  now = Date.now(),
  home = homedir(),
  claudeConfigDir = process.env.CLAUDE_CONFIG_DIR,
  skip = () => false,
}) {
  // Read only: whether Claude Code trusts the lead's folder yet.
  const trusted = (dir) => {
    try {
      return ensureCloneTrust({
        home,
        clone: dir,
        clonesDir: clonesDirOf(orc, orchestratorDir, home),
        grant: false,
        claudeConfigDir,
      });
    } catch {
      return false;
    }
  };
  if (orc.stopped_at) return null;
  let running = 0;
  for (const dir of readLeadsIndex(orchestratorDir)) {
    const lead = readLead(dir);
    if (!lead) continue;
    if (await tmuxAlive(exec, lead.tmuxSession)) {
      running += 1;
      continue;
    }
    if (skip(dir)) continue;
    try {
      const card = await rpcImpl(creds, 'cards.get', { cardId: lead.data.card_id });
      const waitingForTrust =
        card?.lane === 'blocked' && /^trust needed/.test(card.blockedReason ?? '') && !trusted(dir);
      if (card?.lead?.id === lead.data.lead_id && card.lead.state === 'active' && !waitingForTrust)
        return `lead ${lead.feature} is down`;
    } catch {
      // Unknown: look again next time.
    }
  }
  if (!orc.team_id) return null;
  const list = async (lane) => {
    try {
      const cards = await rpcImpl(creds, 'cards.list', { teamId: orc.team_id, lanes: [lane] });
      return Array.isArray(cards) ? cards.filter((c) => c && typeof c === 'object') : [];
    } catch {
      return [];
    }
  };
  const maxLeads =
    Number.isInteger(orc.max_leads) && orc.max_leads > 0 ? orc.max_leads : DEFAULT_MAX_LEADS;
  if (running < maxLeads && (await list('requested')).some((c) => c.held !== true))
    return 'a request is waiting';
  const stranded = (await list('starting')).some(
    (c) => !c.leadId && now - Date.parse(c.updatedAt) > STRANDED_MS,
  );
  return stranded ? 'a card is stranded in starting' : null;
}
