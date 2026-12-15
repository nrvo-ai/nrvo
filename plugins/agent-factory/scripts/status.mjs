// The leads this orchestrator launched on this machine, one line each:
//   <feature>  <lane>  lead:<active|parked|retired|?>  tmux:<alive|gone>  seen:<age>  <folder>
//   node status.mjs <orchestratorDir> <dataDir> [--prune]
// The lane, the lead's own state and its last heartbeat come from Factory (cards.get, with the
// person's token from <dataDir>/credentials.json). The lead's state is the card's lead's when that
// is this lead, else `retired` (a person removed it; the card may have a new lead). A lane Factory
// can't give shows as ?(<code>), with lead:?. With --prune, a lead whose tmux session is gone
// leaves the index and its folder is deleted (only a folder at
// <clones_dir>/<owner>/<repo>/af-<feature>) when its card is merged, or when it is retired and
// finished its stop steps (status stopped or done). A retired lead that didn't is kept, with a
// `kept …` line, since its work may be only in its folder.

import { execFile } from 'node:child_process';
import { lstatSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadCredentials, STATE_FILE } from './lib/agent.mjs';
import { leadsIndexPath, readLead, readLeadsIndex } from './lib/leads-index.mjs';
import { rpc } from './lib/rpc.mjs';
import { readSettings, writeAtomic } from './lib/settings.mjs';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_CLONES_DIR = '~/.agent-factory/repos';

const execFileP = promisify(execFile);
const defaultExec = (cmd, args) => execFileP(cmd, args, { encoding: 'utf8' });

const expandHome = (p, home) =>
  p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;

export function age(fromIso, now) {
  const t = Date.parse(fromIso ?? '');
  if (Number.isNaN(t)) return 'never';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

async function alive(exec, session) {
  try {
    await exec('tmux', ['has-session', '-t', `=${session}`]);
    return true;
  } catch {
    return false;
  }
}

// Whether `dir` is the lead's own folder under clones_dir, a real folder (not a link).
function isFactoryLeadFolder(lead, clonesDir) {
  const repo = lead.data.repo;
  if (
    typeof repo !== 'string' ||
    !REPO.test(repo) ||
    repo.split('/').some((p) => p === '.' || p === '..')
  )
    return false;
  if (resolve(lead.dir) !== join(clonesDir, ...repo.split('/'), lead.tmuxSession)) return false;
  const st = lstatSync(lead.dir, { throwIfNoEntry: false });
  return Boolean(st?.isDirectory() && !st.isSymbolicLink());
}

export async function leadStatus({
  orchestratorDir,
  dataDir,
  exec = defaultExec,
  rpcImpl = rpc,
  now = Date.now(),
  prune = false,
  home = homedir(),
}) {
  const dirs = readLeadsIndex(orchestratorDir);
  if (dirs.length === 0) return { lines: ['No leads.'], pruned: [] };
  const creds = dataDir ? loadCredentials(dataDir) : null;
  let orc = null;
  try {
    orc = readSettings(join(orchestratorDir, STATE_FILE))?.data ?? null;
  } catch {
    // Unreadable: nothing is pruned.
  }
  const clonesDir = resolve(
    orchestratorDir,
    expandHome(String(orc?.clones_dir ?? DEFAULT_CLONES_DIR), home),
  );

  const lines = [];
  const pruned = [];
  const why = new Map(); // pruned folder -> merged | retired
  for (const dir of dirs) {
    const lead = readLead(dir);
    if (!lead) {
      lines.push(`${basename(dir)}  ?(no lead file)  lead:?  tmux:gone  seen:never  ${dir}`);
      continue;
    }
    let lane;
    let state = '?';
    let seen = 'never';
    if (!creds) lane = '?(unauthenticated)';
    else {
      try {
        const card = await rpcImpl(creds, 'cards.get', { cardId: lead.data.card_id });
        lane = card?.lane ?? '?';
        const own = card?.lead?.id === lead.data.lead_id;
        state = own ? String(card.lead.state ?? '?') : 'retired';
        if (own) seen = age(card.lead.lastSeenAt, now);
      } catch (e) {
        lane = `?(${e?.code ?? 'error'})`;
      }
    }
    const running = await alive(exec, lead.tmuxSession);
    lines.push(
      `${lead.feature}  ${lane}  lead:${state}  tmux:${running ? 'alive' : 'gone'}  seen:${seen}  ${dir}`,
    );
    if (!prune || orc?.role !== 'orchestrator' || running || !isFactoryLeadFolder(lead, clonesDir))
      continue;
    if (lane === 'merged') why.set(dir, 'merged');
    else if (state === 'retired') {
      if (['stopped', 'done'].includes(lead.data.status)) why.set(dir, 'retired');
      else
        lines.push(
          `kept ${lead.feature} (retired before its stop steps finished; its work may be only in the folder): ${dir}`,
        );
    }
    if (why.has(dir)) pruned.push(dir);
  }
  if (pruned.length) {
    writeAtomic(
      leadsIndexPath(orchestratorDir),
      `${JSON.stringify(
        dirs.filter((d) => !pruned.includes(d)),
        null,
        2,
      )}\n`,
    );
    for (const dir of pruned) {
      rmSync(dir, { recursive: true, force: true });
      lines.push(`pruned ${basename(dir).slice(3)} (${why.get(dir)}): ${dir}`);
    }
  }
  return { lines, pruned };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const prune = args.includes('--prune');
  const [orchestratorDir, dataDir] = args.filter((a) => a !== '--prune');
  if (!orchestratorDir || !dataDir) {
    console.error('usage: status.mjs <orchestratorDir> <dataDir> [--prune]');
    process.exit(1);
  }
  try {
    const { lines } = await leadStatus({
      orchestratorDir: resolve(orchestratorDir),
      dataDir: resolve(dataDir),
      prune,
    });
    console.log(lines.join('\n'));
  } catch (e) {
    console.error(`status: ${e?.message ?? e}`);
    process.exit(1);
  }
}
