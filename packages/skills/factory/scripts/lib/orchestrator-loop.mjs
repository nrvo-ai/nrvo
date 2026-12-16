// The factory program's main loop: wait on the orchestrator's Factory inbox, handle and ack each
// message, reconcile at start, every 30 minutes and whenever reconcileNeeded finds work, and keep
// the registration alive while a long launch runs. Returns the exit code:
//   0 stopped (the signal fired), 3 the registration was replaced or retired, 4 the token was
//   refused. Factory being unreachable is retried with a backoff, never fatal.
// Every printed line goes through mask() with the key and token, whatever produced it.

import { mask } from './orchestrator.mjs';
import { handleMessage, reconcile } from './orchestrator-work.mjs';

const WAIT_SEC = 55;
const RECONCILE_MS = 30 * 60_000;
const CHECK_MS = 60_000;
const BUSY_PAUSE_MS = 15_000;
const BACKOFF_START_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const WARN_AFTER_FAILURES = 3;

export const REPLACED =
  'This orchestrator was replaced or retired (another one registered for the team, or a person removed it). Start the factory again to register.';
export const TOKEN_REFUSED =
  'Factory refused the saved token. Run `factory.mjs login` (or `npm run factory -- login`) with a new one, then start again.';

class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.exitCode = code;
  }
}

// An error from a call made as the orchestrator: the codes that end the loop become Exit.
function fatal(e, { replacedOnNotFound }) {
  if (e?.code === 'unauthenticated') return new Exit(4);
  if (replacedOnNotFound && e?.code === 'not_found') return new Exit(3);
  return null;
}

export async function runLoop({
  ctx,
  signal,
  sleep,
  now = Date.now,
  needsReconcile = async () => null,
  handle = handleMessage,
  reconcileImpl = reconcile,
  heartbeatMs = 60_000,
}) {
  const print = (line) => ctx.print(mask(line, ctx.secrets?.() ?? []));
  const say = (e) => String(e?.message ?? e);
  let lastReconcile = -Infinity;
  let lastCheck = now();
  let failures = 0;
  let backoff = BACKOFF_START_MS;

  const doReconcile = async (why) => {
    if (why) print(`reconciling: ${why}`);
    lastReconcile = now();
    await reconcileImpl(ctx);
  };

  // Heartbeats while a turn runs; a replaced registration is noticed here too.
  let replaced = false;
  const withHeartbeat = async (fn) => {
    const timer = setInterval(() => {
      // Through a promise, so a call that throws at once can't crash the program.
      Promise.resolve()
        .then(() => ctx.call('orchestrator.heartbeat', {}))
        .catch((e) => {
          if (e?.code === 'not_found') replaced = true;
        });
    }, heartbeatMs);
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
  };

  try {
    while (!signal.aborted) {
      // Reconcile: at start, every 30 minutes, or when the cheap check finds work (once a minute).
      try {
        if (now() - lastReconcile >= RECONCILE_MS) await withHeartbeat(() => doReconcile(null));
        else if (now() - lastCheck >= CHECK_MS) {
          lastCheck = now();
          const why = await needsReconcile();
          if (why) await withHeartbeat(() => doReconcile(why));
        }
      } catch (e) {
        const end = fatal(e, { replacedOnNotFound: false });
        if (end) throw end;
        print(`reconcile failed: ${say(e)}`);
      }
      if (signal.aborted) break;

      let messages;
      try {
        messages = await ctx.call('inbox.wait', { waitSec: WAIT_SEC }, { signal });
      } catch (e) {
        if (signal.aborted) break;
        const end = fatal(e, { replacedOnNotFound: true });
        if (end) throw end;
        failures++;
        if (failures === WARN_AFTER_FAILURES)
          print(`cannot reach Factory (${e?.code ?? 'error'}): ${say(e)}; retrying`);
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
        continue;
      }
      if (failures >= WARN_AFTER_FAILURES) print('reached Factory again');
      failures = 0;
      backoff = BACKOFF_START_MS;

      let unacked = false;
      for (const msg of messages ?? []) {
        if (signal.aborted) break;
        try {
          await withHeartbeat(() => handle(ctx, msg));
          await ctx.call('inbox.ack', { messageId: msg.id });
        } catch (e) {
          const end = fatal(e, { replacedOnNotFound: false });
          if (end) throw end;
          if (replaced) throw new Exit(3);
          unacked = true;
          print(`message ${msg.id} (${msg.kind}) failed, will retry: ${say(e)}`);
        }
        if (replaced) throw new Exit(3);
      }
      // inbox.wait answers at once while a message is unacked: pause instead of spinning.
      if (unacked && !signal.aborted) await sleep(BUSY_PAUSE_MS, signal);
    }
    return 0;
  } catch (e) {
    if (!(e instanceof Exit)) throw e;
    print(e.exitCode === 3 ? REPLACED : TOKEN_REFUSED);
    return e.exitCode;
  }
}
