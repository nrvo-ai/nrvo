// Product analytics over PostHog's capture API. One `op_ran` event per op a person runs and one
// `$exception` per uncaught error. Events carry only the fields of OpEvent (never an op's input,
// output or error message) and go out with `fetch` inside `waitUntil`, so analytics never delays
// or fails a request. Without a key nothing is sent. (No posthog-node: it batches for long-lived
// processes, which a Worker is not.)

import { type Actor, AppError, type Surface } from '@nrvo/kernel';

/** The only properties an `op_ran` event carries. */
export interface OpEvent {
  app: string;
  op: string;
  surface: Surface;
  via: Actor['via'];
  clientName: string | null;
  userId: string;
  durationMs: number;
  ok: boolean;
  errorCode: string | null;
}

export interface AnalyticsConfig {
  /** The PostHog project key; without it nothing is sent. */
  key?: string;
  host: string;
  app: string;
}

export interface Analytics {
  /** The app name every event carries. */
  readonly app: string;
  opRan(e: OpEvent): void;
  exception(err: unknown, context: { op?: string; userId?: string }): void;
}

export const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';

export function createAnalytics(
  config: AnalyticsConfig,
  waitUntil: (p: Promise<unknown>) => void,
): Analytics {
  const key = config.key?.trim();
  const send = (event: string, distinctId: string, properties: Record<string, unknown>) => {
    if (!key) return;
    // Everything inside the try: analytics must never replace the op's own result or error.
    try {
      const url = `${config.host.replace(/\/$/, '')}/batch/`;
      const body = JSON.stringify({
        api_key: key,
        batch: [
          { event, distinct_id: distinctId, properties, timestamp: new Date().toISOString() },
        ],
      });
      waitUntil(
        fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
          .then((r) => r.body?.cancel())
          .catch(() => {}),
      );
    } catch {}
  };
  return {
    app: config.app,
    opRan(e) {
      send('op_ran', e.userId, { ...e });
    },
    exception(err, context) {
      // Raw error text can hold user input (zod messages name input keys; an AppError's message
      // may quote what was asked for): only an `internal` AppError's message (the sanitized,
      // generic one) is sent; anything else as a fixed text and its name.
      const safe = err instanceof AppError && err.code === 'internal';
      send('$exception', context.userId || `${config.app}-server`, {
        $exception_message: safe ? err.message : 'Unexpected error',
        $exception_type: err instanceof Error ? err.name : 'Error',
        op: context.op ?? null,
        ...(context.userId ? {} : { $process_person_profile: false }),
      });
    },
  };
}
