import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentRef, loadCredentials, readAgent, STATE_FILE } from '../scripts/lib/agent.mjs';
import { writeSettings } from '../scripts/lib/settings.mjs';
import { tempDir } from './tmp.mjs';

const tmp = () => tempDir('af-agent-');

test('readAgent reads an orchestrator and a lead', () => {
  const o = tmp();
  writeSettings(join(o, STATE_FILE), {
    role: 'orchestrator',
    orchestrator_id: 'orc_1',
    key: 'fak_a',
    max_leads: 3,
  });
  const orc = readAgent(o);
  assert.equal(orc.role, 'orchestrator');
  assert.equal(orc.id, 'orc_1');
  assert.equal(orc.key, 'fak_a');
  assert.equal(orc.file, join(o, STATE_FILE));
  assert.equal(orc.data.max_leads, 3);
  assert.deepEqual(agentRef(orc), { orchestratorId: 'orc_1', key: 'fak_a' });

  const l = tmp();
  writeSettings(join(l, STATE_FILE), { role: 'lead', lead_id: 'lead_1', key: 'fak_b' });
  const lead = readAgent(l);
  assert.equal(lead.id, 'lead_1');
  assert.deepEqual(agentRef(lead), { leadId: 'lead_1', key: 'fak_b' });
});

test('readAgent ignores a malformed file', () => {
  const d = tmp();
  mkdirSync(join(d, '.claude'));
  writeFileSync(join(d, STATE_FILE), '---\nthis is not: yaml: at all\n- nope\n---\nbody\n');
  assert.equal(readAgent(d), null);
  assert.equal(readAgent(tmp()), null);
});

test('readAgent returns null for an unknown role or a missing id or key', () => {
  const d = tmp();
  writeSettings(join(d, STATE_FILE), { role: 'boss', lead_id: 'x', key: 'k' });
  assert.equal(readAgent(d), null);
  writeSettings(join(d, STATE_FILE), { role: 'lead', key: 'k' });
  assert.equal(readAgent(d), null);
  writeSettings(join(d, STATE_FILE), { role: 'lead', lead_id: 'x' });
  assert.equal(readAgent(d), null);
});

test('loadCredentials returns null without the file', () => {
  assert.equal(loadCredentials(tmp()), null);
});

test('loadCredentials reads the saved credentials', () => {
  const d = tmp();
  writeFileSync(
    join(d, 'credentials.json'),
    JSON.stringify({ factoryUrl: 'https://f.example', token: 't' }),
  );
  assert.deepEqual(loadCredentials(d), { factoryUrl: 'https://f.example', token: 't' });
});

test('loadCredentials drops a trailing slash from the Factory URL', () => {
  const d = tmp();
  writeFileSync(
    join(d, 'credentials.json'),
    JSON.stringify({ factoryUrl: 'https://f.example//', token: 't' }),
  );
  assert.deepEqual(loadCredentials(d), { factoryUrl: 'https://f.example', token: 't' });
});
