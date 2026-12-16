// Stops every running lead this orchestrator launched on this machine:
//   node stop.mjs <orchestratorDir>
// For each lead in the index whose tmux session is running: `status: stopping` in its lead file
// (so the stop gate lets it stop) and no `relaunches` history (resuming it is no crash), then C-c and the stop prompt through tmux send-keys. The lead
// then follows the stop steps of /agent-factory:lead. Cards stay where they are. The orchestrator
// file gets `stopped_at`, so the orchestrator relaunches nothing until the factory is
// started again (factory.mjs start). Leads already done or parked are left alone. A lead that can't be stopped is reported,
// and the rest are still stopped. Prints how many leads were stopped.

import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { STATE_FILE } from './lib/agent.mjs';
import { readLead, readLeadsIndex } from './lib/leads-index.mjs';
import { readSettings, writeSettings } from './lib/settings.mjs';

const FINISHED = ['done', 'parked'];

export const STOP_PROMPT =
  'Stop now: commit your work and follow the stop steps in /agent-factory:lead.';

const execFileP = promisify(execFile);
const defaultExec = (cmd, args) => execFileP(cmd, args, { encoding: 'utf8' });

export async function stopLeads({ orchestratorDir, exec = defaultExec, now = Date.now() }) {
  const orcFile = join(orchestratorDir, STATE_FILE);
  const orc = readSettings(orcFile);
  if (orc?.data?.role === 'orchestrator')
    writeSettings(orcFile, { ...orc.data, stopped_at: new Date(now).toISOString() }, orc.body);

  let stopped = 0;
  const notRunning = [];
  const failed = [];
  for (const dir of readLeadsIndex(orchestratorDir)) {
    const lead = readLead(dir);
    // A lead that finished is closing its session on its own; leave its file as it is.
    if (!lead || FINISHED.includes(lead.data.status)) continue;
    const target = `=${lead.tmuxSession}:`;
    try {
      await exec('tmux', ['has-session', '-t', `=${lead.tmuxSession}`]);
    } catch {
      notRunning.push(lead.feature);
      continue;
    }
    try {
      // Re-read so a write the lead made meanwhile is kept. Its relaunch history goes too: the
      // relaunch that resumes it is not a crash.
      const current = readLead(dir) ?? lead;
      if (FINISHED.includes(current.data.status)) continue;
      const { relaunches, ...data } = current.data;
      writeSettings(current.file, { ...data, status: 'stopping' }, current.body);
      await exec('tmux', ['send-keys', '-t', target, 'C-c']);
      await exec('tmux', ['send-keys', '-t', target, '-l', STOP_PROMPT]);
      await exec('tmux', ['send-keys', '-t', target, 'Enter']);
      stopped += 1;
    } catch (e) {
      failed.push({ feature: lead.feature, error: String(e?.message ?? e).split('\n')[0] });
    }
  }
  return { stopped, notRunning, failed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [orchestratorDir] = process.argv.slice(2);
  if (!orchestratorDir) {
    console.error('usage: stop.mjs <orchestratorDir>');
    process.exit(1);
  }
  try {
    const { stopped, notRunning, failed } = await stopLeads({
      orchestratorDir: resolve(orchestratorDir),
    });
    console.log(`Stopped ${stopped} lead${stopped === 1 ? '' : 's'}.`);
    if (notRunning.length) console.log(`Not running: ${notRunning.join(', ')}`);
    for (const f of failed) console.log(`Could not stop ${f.feature}: ${f.error}`);
  } catch (e) {
    console.error(`stop: ${e?.message ?? e}`);
    process.exit(1);
  }
}
