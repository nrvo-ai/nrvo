// Shows or changes the orchestrator's settings in its state file, without the key, so the model
// never reads or writes that file itself.
//   node orchestrator-state.mjs <orchestratorDir> [--set <field>=<value>]...
// Prints the state file's fields as one JSON line, with `key` left out and `has_key: true` in its
// place ({} when there is no file). --set changes only these, in an orchestrator's file:
//   trust_clones=true|false   allow_rules=declined   max_leads=<1-999>   clones_dir=<path>
// Every other field and the notes are kept; the file is written atomically, 0600.
// Exit 1 when there is no orchestrator file to change or it is malformed, 2 on bad usage.

import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { STATE_FILE } from './lib/agent.mjs';
import { parseArgs, publicView } from './lib/orchestrator.mjs';
import { readSettings, writeSettings } from './lib/settings.mjs';

const SETTABLE = {
  trust_clones: (v) => (v === 'true' ? true : v === 'false' ? false : undefined),
  allow_rules: (v) => (v === 'declined' ? v : undefined),
  max_leads: (v) => (/^[1-9]\d{0,2}$/.test(v) ? Number(v) : undefined),
  clones_dir: (v) => (v.trim() !== '' && !/[\n\r]/.test(v) ? v : undefined),
};

const usage =
  'usage: orchestrator-state.mjs <orchestratorDir> [--set trust_clones=true|false | allow_rules=declined | max_leads=<n> | clones_dir=<path>]...';

function fail(code, message) {
  console.error(`orchestrator-state: ${message}`);
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2), [], ['set']);
  if (!args || args.positional.length !== 1) fail(2, usage);
  const changes = {};
  for (const set of args.multi.set) {
    const i = set.indexOf('=');
    const field = i > 0 ? set.slice(0, i) : set;
    const parsed = i > 0 && SETTABLE[field] ? SETTABLE[field](set.slice(i + 1)) : undefined;
    if (parsed === undefined) fail(2, `cannot set ${JSON.stringify(field)} that way\n${usage}`);
    changes[field] = parsed;
  }
  const file = join(resolve(args.positional[0]), STATE_FILE);
  let saved;
  try {
    saved = readSettings(file);
  } catch {
    // Never echo the parse error: it quotes the offending line, which may be the key.
    fail(1, `${file} is malformed`);
  }
  if (Object.keys(changes).length) {
    if (saved?.data?.role !== 'orchestrator')
      fail(
        1,
        `${file} is not an orchestrator's state file; start the factory there first (factory.mjs start)`,
      );
    saved = { data: { ...saved.data, ...changes }, body: saved.body };
    writeSettings(file, saved.data, saved.body);
  }
  console.log(JSON.stringify(publicView(saved?.data)));
}
