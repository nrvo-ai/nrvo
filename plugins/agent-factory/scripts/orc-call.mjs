// Calls a Factory op as this folder's orchestrator, adding its id and key from the state file, so
// the key never appears in the model's tool calls. Prints only Factory's result.
//   node orc-call.mjs --data-dir <dir> <orchestratorDir> <op> [<input JSON>]
// <op> is one of the orchestrator's keyed ops, named as the MCP tools are:
//   cards_claim  { cardId }                       → cards.claim { orchestratorId, key, cardId }
//   cards_move   { cardId, lane, reason? }        → cards.move  { agent, cardId, lane, reason? }
//   inbox_wait   (no input: answers at once)      → inbox.wait  { agent }
//   inbox_ack    { messageId, replyUrl? }         → inbox.ack   { agent, messageId, replyUrl? }
// The input must not carry credentials (key, agent, orchestratorId, lead, orchestrator). The call
// uses the person's token from <dir>/credentials.json. Prints the result as one JSON line, with
// the key masked as `[key]` should Factory ever echo it. A Factory error prints
// `orc-call: <code>: <message>` on stderr and exits 1; bad usage exits 2.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCredentials, readAgent } from './lib/agent.mjs';
import { mask, parseArgs } from './lib/orchestrator.mjs';
import { rpc } from './lib/rpc.mjs';

const OPS = {
  cards_claim: { op: 'cards.claim', flat: true },
  cards_move: { op: 'cards.move' },
  inbox_wait: { op: 'inbox.wait' },
  inbox_ack: { op: 'inbox.ack' },
};
const CREDENTIAL_FIELDS = ['key', 'agent', 'orchestratorId', 'lead', 'leadId', 'orchestrator'];

const usage = `usage: orc-call.mjs --data-dir <dir> <orchestratorDir> <${Object.keys(OPS).join('|')}> [<input JSON>]`;

function fail(code, message) {
  console.error(`orc-call: ${message}`);
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2), ['data-dir']);
  if (!args || !args.flags['data-dir'] || args.positional.length < 2 || args.positional.length > 3)
    fail(2, usage);
  const [dir, name, json] = args.positional;
  const spec = Object.hasOwn(OPS, name) ? OPS[name] : null;
  if (!spec) fail(2, `unknown op ${JSON.stringify(name)}\n${usage}`);
  let input = {};
  if (json !== undefined) {
    try {
      input = JSON.parse(json);
    } catch {
      fail(2, 'the input is not JSON');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input))
      fail(2, 'the input must be a JSON object');
    const bad = CREDENTIAL_FIELDS.filter((f) => f in input);
    if (bad.length)
      fail(2, `the input must not carry ${bad.join(', ')}: the script adds the orchestrator's own`);
  }
  const agent = readAgent(resolve(dir));
  if (agent?.role !== 'orchestrator')
    fail(
      1,
      `no orchestrator registration in ${resolve(dir)}; start the factory there first (factory.mjs start)`,
    );
  const creds = loadCredentials(resolve(args.flags['data-dir']));
  if (!creds) fail(1, 'no saved Factory credentials');
  const me = { orchestratorId: agent.id, key: agent.key };
  const body = spec.flat ? { ...input, ...me } : { ...input, agent: me };
  const secrets = [agent.key, creds.token];
  try {
    const result = await rpc(creds, spec.op, body);
    console.log(mask(JSON.stringify(result ?? null), secrets));
  } catch (e) {
    const what = e?.name === 'FactoryError' ? `${e.code}: ${e.message}` : 'failed';
    fail(1, mask(what, secrets));
  }
}
