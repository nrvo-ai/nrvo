// What the orchestrator does, as code: the orchestrate skill's "Messages" and "Reconcile"
// sections. Everything outside comes through `ctx`, so the factory program wires in the real
// launcher, status and Factory calls, and the tests a fake:
//   orc()                     the state file's fields (no key), read again on each call
//   call(op, input)           a Factory call as the orchestrator (the caller adds id and key)
//   personRpc(op, input)      a Factory call as the person (cards.list, cards.get)
//   launch(cardId, feature)   launch-lead; resolves { leadId, label, worktree, tmuxSession }
//   relaunch(leadDir)         relaunch-lead's result
//   status({ prune })         status.mjs's { lines, pruned }
//   print(line)               one line on the terminal
//   now()                     milliseconds
// Card titles, message bodies and urls are GitHub text: printed only through clean(), and never
// acted on.

import { clean, featureName } from './orchestrator-text.mjs';

const STRANDED_MS = 10 * 60_000;
// How long a lead is left alone after it crashed twice (the launcher's own window), or after a
// relaunch failed, before the next try and the next printed line.
const CRASHED_HOLD_MS = 60 * 60_000;
const FAILED_HOLD_MS = 30 * 60_000;
const DEFAULT_MAX_LEADS = 3;
// The launcher ends its message with `(the card is now blocked)` or `(<reason>; the card is now blocked)`.
const BLOCKED_SUFFIX = 'the card is now blocked)';

// `<feature>  <lane>  lead:<state>  tmux:<alive|gone>  seen:<age>  <dir>`, or null for any other line.
export function parseStatusLine(text) {
  const parts = String(text).split(/ {2,}/);
  if (parts.length < 6 || !parts[2].startsWith('lead:') || !parts[3].startsWith('tmux:'))
    return null;
  return {
    feature: parts[0],
    lane: parts[1],
    lead: parts[2].slice(5),
    tmux: parts[3].slice(5),
    dir: parts.slice(5).join('  '),
  };
}

export const runningLeads = (lines) =>
  lines.map(parseStatusLine).filter((l) => l?.tmux === 'alive').length;

const maxLeads = (orc) => {
  const n = Number(orc.max_leads);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_LEADS;
};

async function hasSlot(ctx) {
  const { lines } = await ctx.status({ prune: false });
  return runningLeads(lines) < maxLeads(ctx.orc());
}

// Claims (unless `claimed`), names and launches one card. A launcher failure that did not block
// the card itself moves it to blocked, so no card sits in starting without a lead.
async function startCard(ctx, card, { claim = true } = {}) {
  let detail = card;
  if (claim) {
    try {
      detail = (await ctx.call('cards.claim', { cardId: card.id })) ?? card;
    } catch (e) {
      if (e?.code === 'conflict') {
        ctx.print(`skipped card ${card.id}: another claim won or it moved on`);
        return 'skipped';
      }
      throw e;
    }
  }
  const title = detail?.title ?? card.title ?? '';
  const feature = featureName(title, card.id);
  try {
    const out = await ctx.launch(card.id, feature);
    ctx.print(
      `started ${out.label} for "${clean(title)}": tmux attach -t ${out.tmuxSession} to watch`,
    );
    return 'launched';
  } catch (e) {
    const message = clean(e?.message ?? String(e));
    if (message.endsWith(BLOCKED_SUFFIX)) {
      ctx.print(`blocked card ${card.id} ("${clean(title)}"): ${message}`);
      return 'blocked';
    }
    await ctx.call('cards.move', {
      cardId: card.id,
      lane: 'blocked',
      reason: `launch failed: ${message}`.slice(0, 1000),
    });
    ctx.print(`blocked card ${card.id} ("${clean(title)}"): launch failed: ${message}`);
    return 'blocked';
  }
}

// Handles one inbox message. Throws only on an unexpected error: the caller then leaves it
// unacked, so it comes back.
export async function handleMessage(ctx, msg) {
  const where = clean(msg.url);
  switch (msg.kind) {
    case 'new_request': {
      if (ctx.orc().stopped_at) return;
      if (String(msg.body ?? '').startsWith('[fork]')) {
        ctx.print(
          `@agent on a pull request from a fork, which can't be adopted yet (nrvo-ai/nrvo#627): ${where}`,
        );
        return;
      }
      if (!msg.cardId) return;
      if (!(await hasSlot(ctx))) {
        ctx.print(`card ${msg.cardId} waits: ${maxLeads(ctx.orc())} leads are running`);
        return;
      }
      await startCard(ctx, { id: msg.cardId, title: '' });
      return;
    }
    case 'mention':
      ctx.print(
        `@agent on a card with no lead yet, from ${clean(msg.authorLogin)}: "${clean(msg.body)}" (${where})`,
      );
      return;
    case 'closed':
      return;
    default:
      ctx.print(`message ${clean(msg.kind)}: ${where}`);
  }
}

// ctx.held(leadDir): whether a lead is held back for now (factory.mjs passes it to the
// reconcile check too, so a held lead doesn't trigger a reconcile every minute).
function ensureHolds(ctx) {
  ctx.holds ??= new Map(); // leadDir -> until (ms)
  ctx.held ??= (dir) => (ctx.holds.get(dir) ?? 0) > ctx.now();
}

// One step of the reconcile: its failure is printed and the reconcile goes on, except a refused
// token, which ends the program.
async function step(ctx, what, fn) {
  try {
    return await fn();
  } catch (e) {
    if (e?.code === 'unauthenticated') throw e;
    ctx.print(`${what} failed: ${e?.code ? `${e.code}: ` : ''}${clean(e?.message ?? e)}`);
    return undefined;
  }
}

// The orchestrate skill's reconcile, in order.
export async function reconcile(ctx) {
  ensureHolds(ctx);
  const { lines } = await ctx.status({ prune: true });
  ctx.kept ??= new Set();
  for (const l of lines) {
    if (l.startsWith('pruned ')) ctx.print(l);
    if (l.startsWith('kept ') && !ctx.kept.has(l)) {
      ctx.kept.add(l);
      ctx.print(l);
    }
  }
  const orc = ctx.orc();
  if (orc.stopped_at) return;

  // Relaunch crashed leads: only those Factory says are still active.
  for (const s of lines.map(parseStatusLine)) {
    if (s?.lead !== 'active' || s.tmux !== 'gone' || ctx.held(s.dir)) continue;
    let out;
    try {
      out = await ctx.relaunch(s.dir);
    } catch (e) {
      ctx.holds.set(s.dir, ctx.now() + FAILED_HOLD_MS);
      ctx.print(
        `could not restart ${s.feature} (trying again in 30 minutes): ${clean(e?.message ?? e)}`,
      );
      continue;
    }
    if (out?.relaunched) ctx.print(`restarted ${s.feature}${out.fresh ? ' (from the start)' : ''}`);
    else if (out?.crashedTwice) {
      ctx.holds.set(s.dir, ctx.now() + CRASHED_HOLD_MS);
      if (out.lane !== 'blocked')
        await step(ctx, `blocking card ${out.cardId}`, () =>
          ctx.call('cards.move', {
            cardId: out.cardId,
            lane: 'blocked',
            reason: `lead crashed twice; see ${orc.host}:${s.dir}`,
          }),
        );
      ctx.print(`${s.feature} crashed twice within an hour; its card is blocked`);
    }
  }

  // Stranded cards: claimed, no lead, untouched for 10 minutes.
  const starting = await ctx.personRpc('cards.list', { teamId: orc.team_id, lanes: ['starting'] });
  for (const card of starting ?? []) {
    if (card.leadId || ctx.now() - Date.parse(card.updatedAt) <= STRANDED_MS) continue;
    if (!(await hasSlot(ctx))) break;
    await step(ctx, `starting card ${card.id}`, () =>
      startCard(ctx, card, { claim: card.orchestratorId !== orc.orchestrator_id }),
    );
  }

  // Waiting requests, oldest first, while there is a free slot.
  const requested = await ctx.personRpc('cards.list', {
    teamId: orc.team_id,
    lanes: ['requested'],
  });
  const waiting = [...(requested ?? [])].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  for (const card of waiting) {
    if (!(await hasSlot(ctx))) break;
    await step(ctx, `starting card ${card.id}`, () => startCard(ctx, card));
  }
}
