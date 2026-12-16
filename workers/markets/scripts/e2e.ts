// End-to-end check of the market Worker against the real analysis service (README, "Run it
// locally"): the service from compose.market.yaml, seeded with contract-fixtures/entities.json, and
// the Worker under `cf dev` with DEV_LOGIN=1, MARKETS_REQUIRE_APPROVAL=0 and the service's
// ANALYSIS_SECRET in .dev.vars.
//
//   npm run e2e -w @nrvo/markets-worker [-- --url http://localhost:5186 --analysis http://127.0.0.1:8791]
//
// Signs in a fresh account through the dev sign-in (so each run starts on an empty desk), then
// over the Worker's HTTP RPC: desks.list → two exposures → a label with two members → runs.start
// full → runs.get until the service run is done (owned by the desk) → market.read run.orphans is
// empty and names the run's snapshotAt → undo the label
// (its memberships, then its creation) → runs.start authored, built on the full run, with a higher
// snapshotSeq. With market data for WMT on the service (README) it also checks the market and company reads as of a
// past day; without, it prints a skip line. Prints ok/FAIL lines; exits 0 when every check passes, else 1.

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return (i > 0 ? process.argv[i + 1] : undefined) ?? fallback;
};
const BASE = arg('url', 'http://localhost:5186').replace(/\/+$/, '');
const ANALYSIS = arg('analysis', 'http://127.0.0.1:8791').replace(/\/+$/, '');
const RUN_TIMEOUT_MS = 60_000;

// Entity ids of services/analysis/contract-fixtures/entities.json (the seed the README loads).
const ZIM = 'e_zimkfjw3qhd7a2bn';
const WMT = 'e_wmtcg5r2xv4pl7ya';
const FREIGHT_PPI = 'e_fppiq3n6hzt2dkw5';

let failures = 0;
function check(label: string, cond: unknown, extra?: unknown): boolean {
  if (cond) console.log(`ok   ${label}`);
  else {
    failures++;
    console.log(`FAIL ${label}`, extra === undefined ? '' : JSON.stringify(extra));
  }
  return Boolean(cond);
}
/** A check the next steps depend on: on failure, stop here. */
function must(label: string, cond: unknown, extra?: unknown): void {
  if (!check(label, cond, extra)) finish();
}
function finish(): never {
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

let cookie = '';

type Answer<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

/** One op over /api/rpc/<op> as the signed-in person. */
async function rpc<T>(op: string, input: unknown): Promise<Answer<T>> {
  const res = await fetch(`${BASE}/api/rpc/${op}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => null)) as Answer<T> | null;
  return body ?? { ok: false, error: { code: `http_${res.status}`, message: 'not a JSON answer' } };
}

/** An op whose answer the next steps need: its data, or a FAIL line and the end of the run. */
async function data<T>(label: string, op: string, input: unknown): Promise<T> {
  const a = await rpc<T>(op, input);
  if (!a.ok) must(label, false, a.error);
  return (a as { data: T }).data;
}

interface RunOut {
  id: string;
  scope: 'full' | 'authored';
  snapshotSeq: number;
  serviceRunId: string | null;
  status: 'queued' | 'started' | 'failed';
  error: string | null;
}
interface RunDetail {
  run: RunOut;
  service: {
    runId: string;
    owner: string;
    snapshotAt: string;
    status: 'queued' | 'running' | 'done' | 'failed';
    baseRunId: string | null;
    snapshotSeq: number;
    error: string | null;
    orphans: unknown[];
  } | null;
  serviceError: string | null;
  delivery: { attempts: number; nextAttemptAt: string } | null;
}

/** runs.get until the desk's row is started and the service's run done (or either fails). */
async function waitDone(deskId: string, id: string): Promise<RunDetail> {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  for (;;) {
    const d = await data<RunDetail>('runs.get', 'runs.get', { deskId, id });
    if (d.run.status === 'failed' || d.service?.status === 'failed') return d;
    if (d.run.status === 'started' && d.service?.status === 'done') return d;
    if (Date.now() > deadline) return d;
    await new Promise((r) => setTimeout(r, 500));
  }
}

// ── the service is up (unsigned /healthz) ──
{
  const res = await fetch(`${ANALYSIS}/healthz`).catch(() => null);
  must(
    `analysis service answers ${ANALYSIS}/healthz`,
    res?.ok,
    'start it: docker compose -f compose.market.yaml --env-file .env.market up -d',
  );
}

// ── sign in a fresh account (its own personal desk) ──
{
  const email = `e2e-${Date.now().toString(36)}@example.com`;
  const res = await fetch(`${BASE}/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ email }),
  }).catch((e: unknown) => {
    must(`Worker reachable at ${BASE}`, false, String(e));
    throw e;
  });
  cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  must(
    `dev login as ${email}`,
    res.ok && cookie,
    `${res.status}: is cf dev running with DEV_LOGIN=1?`,
  );
}

const desks = await data<{ deskId: string; name: string }[]>('desks.list', 'desks.list', {});
must('desks.list returns the personal desk', desks.length === 1, desks);
const deskId = desks[0]!.deskId;

// ── authored data: two exposures and a label with two members ──
const exposure = (fromId: string, toId: string, kind: string, effect: string, strength: number) =>
  data<{ id: string; fromId: string; toId: string }>(
    `exposures.upsert ${fromId} → ${toId}`,
    'exposures.upsert',
    { deskId, fromId, toId, kind, effect, strength, citationDate: '2026-11-30', citations: [] },
  );
const e1 = await exposure(ZIM, WMT, 'supplier', 'negative', 0.6);
const e2 = await exposure(FREIGHT_PPI, ZIM, 'input_cost', 'positive', 0.8);
check('exposures.upsert writes two exposures (checked against the service)', e1.id && e2.id);

const label = await data<{ id: string }>('labels.upsert', 'labels.upsert', {
  deskId,
  name: 'Shipping (e2e)',
  level: 0,
  specialist: 'shipping',
  evidence: [{ kind: 'exposure', ref: e1.id }],
});
const members: string[] = [];
for (const memberId of [ZIM, WMT])
  members.push(
    (
      await data<{ id: string }>(`labels.addMember ${memberId}`, 'labels.addMember', {
        deskId,
        labelId: label.id,
        memberKind: 'asset',
        memberId,
      })
    ).id,
  );
check('labels.upsert and labels.addMember write a label with two members', members.length === 2);

// ── a full run, started through the desk's outbox, computed by the service ──
const full = await data<RunOut>('runs.start full', 'runs.start', { deskId, scope: 'full' });
check('runs.start full answers queued', full.status === 'queued', full);
const fullDone = await waitDone(deskId, full.id);
must(
  `runs.get: started and the service run done within ${RUN_TIMEOUT_MS / 1000} s`,
  fullDone.run.status === 'started' && fullDone.service?.status === 'done',
  fullDone,
);
check(
  'the service run carries the desk run’s snapshotSeq, the desk as owner, and no orphans',
  fullDone.service?.snapshotSeq === full.snapshotSeq &&
    fullDone.service?.owner === deskId &&
    fullDone.service?.orphans.length === 0,
  fullDone.service,
);

const orphans = await data<{
  runId: string;
  snapshotSeq: number;
  snapshotAt: string;
  rows: unknown[];
}>('market.read run.orphans', 'market.read', {
  deskId,
  name: 'run.orphans',
  runId: fullDone.run.serviceRunId,
});
check(
  'market.read run.orphans is empty and names its run',
  orphans.rows.length === 0 &&
    orphans.runId === fullDone.run.serviceRunId &&
    orphans.snapshotSeq === full.snapshotSeq &&
    orphans.snapshotAt === fullDone.service?.snapshotAt,
  orphans,
);

// ── market data, when the service has any for WMT ──
{
  type Row = Record<string, string | number | null>;
  const read = async (name: string, params: unknown, asOf?: string) =>
    rpc<{ rows: Row[] }>('market.read', {
      deskId,
      name,
      params,
      asOf,
      limit: 500,
      runId: fullDone.run.serviceRunId,
    });
  const rows = async (name: string, params: unknown, asOf?: string) => {
    const a = await read(name, params, asOf);
    if (!a.ok) check(`market.read ${name}`, false, a.error);
    return a.ok ? a.data.rows : [];
  };
  // Walmart split 3 for 1 on 2024-02-26.
  const D = '2024-02-23';
  const around = { ids: [WMT], from: D, to: D };
  const probe = await read('bars.series', { ...around, adjust: 'none' });
  if (!probe.ok || probe.data.rows.length === 0) {
    console.log('skip market reads: the service has no bars of WMT (services/analysis/README.md)');
  } else {
    const raw = Number(probe.data.rows[0]!.close);
    const before = Number((await rows('bars.series', around, D))[0]?.close);
    const after = Number((await rows('bars.series', around))[0]?.close);
    check(
      'bars.series: a split adjusts earlier prices only from its ex-date on',
      Math.abs(before / raw - 1) < 1e-6 && Math.abs((after * 3) / raw - 1) < 1e-6,
      { raw, before, after },
    );
    for (const interval of ['1d', '1w', '1mo']) {
      const got = await rows('bars.series', { ids: [WMT], interval, last: 5 }, D);
      check(
        `bars.series ${interval} as of ${D} returns nothing later`,
        got.length === 5 && got.every((r) => String(r.through ?? r.date) <= D),
        got,
      );
    }
    const actions = await rows('actions.list', { ids: [WMT] }, D);
    check(
      `actions.list as of ${D} has dividends and not the later split`,
      actions.length > 0 && actions.every((r) => String(r.exDate) <= D),
      actions.at(-1),
    );
    check(
      'ingest.coverage by year marks the early years as survivors only',
      (await rows('ingest.coverage', { by: 'year' }))[0]?.survivorsOnly,
    );
    check('ingest.status lists the ingests', (await rows('ingest.status', {})).length > 0);
    const [walmart] = await rows('company.profile', { ids: [WMT] }, D);
    if (walmart?.companyId) {
      check(
        'company.profile gives the industry of a past day, from the report of then',
        walmart.majorGroup === '53' && walmart.sicBasis === 'published',
        walmart,
      );
    } else console.log('skip company.profile: the service has read nothing of the SEC');
    const found = await rpc<{ id: string; ticker: string | null; name: string }[]>(
      'market.entities',
      { deskId, q: 'Supply Chain Pressure' },
    );
    const gscpi = found.ok ? found.data[0]?.id : undefined;
    if (check('market.entities finds GSCPI', gscpi, found)) {
      const now = await rows('drivers.series', { ids: [gscpi] });
      const earlier = await rows('drivers.series', { ids: [gscpi] }, D);
      check(
        'drivers.series has GSCPI now, and nothing from before its first download',
        now.length > 300 && earlier.length === 0,
        { now: now.length, earlier: earlier.length },
      );
    }
  }
}

// ── undo the label: its memberships first (a label with members cannot be un-created) ──
{
  const changes = await data<
    { id: string; entity: string; entityId: string; kind: string; revertedAt: string | null }[]
  >('changes.list', 'changes.list', { deskId, limit: 50 });
  const mine = new Set([label.id, ...members]);
  // changes.list is newest first: the memberships, then the label's creation.
  const undo = changes.filter((c) => mine.has(c.entityId) && !c.revertedAt);
  let undone = 0;
  for (const c of undo) {
    const a = await rpc<{ changeId: string }>('changes.revert', { changeId: c.id });
    if (check(`changes.revert ${c.entity} ${c.kind}`, a.ok, a.ok ? undefined : a.error)) undone++;
  }
  const left = await data<{ items: { id: string }[] }>('authored.list', 'authored.list', {
    deskId,
    kind: 'label',
  });
  check(
    'the label and its memberships are undone',
    undone === 3 && !left.items.some((l) => l.id === label.id),
    { undone, labels: left.items },
  );
}

// ── an authored run: built on the full run, from a later snapshot ──
const authored = await data<RunOut>('runs.start authored', 'runs.start', {
  deskId,
  scope: 'authored',
});
check(
  `runs.start authored has a higher snapshotSeq (${full.snapshotSeq} → ${authored.snapshotSeq})`,
  authored.snapshotSeq > full.snapshotSeq,
  authored,
);
const authoredDone = await waitDone(deskId, authored.id);
check(
  'the authored run is done on the service, built on the full run',
  authoredDone.service?.status === 'done' &&
    authoredDone.service.baseRunId === fullDone.run.serviceRunId &&
    authoredDone.service.snapshotSeq === authored.snapshotSeq,
  authoredDone,
);

finish();
