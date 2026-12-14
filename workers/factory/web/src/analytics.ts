// Web analytics: posthog-js is loaded only when /api/capabilities reports a key (the key reaches
// the browser at run time, never in the bundle). Session replay is off: screens show transcripts
// and private notes.

import { posthogOptions } from './posthogOptions.ts';

type PostHog = typeof import('posthog-js').default;

let ph: Promise<PostHog | null> | null = null;

/** Start PostHog once; a no-op when `config` is null. A failed load leaves analytics off. */
export function initAnalytics(config: { key: string; host: string } | null): void {
  if (!config || ph) return;
  ph = import('posthog-js')
    .then(({ default: posthog }) => {
      posthog.init(config.key, posthogOptions(config.host));
      return posthog;
    })
    .catch(() => null);
}

export function identifyUser(id: string): void {
  void ph?.then((p) => p?.identify(id)).catch(() => {});
}

/** Forget the user (sign-out); never rejects, so navigation is never blocked. */
export async function resetAnalytics(): Promise<void> {
  try {
    await ph?.then((p) => p?.reset());
  } catch {}
}
