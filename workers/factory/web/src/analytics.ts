// Web analytics: posthog-js is loaded only when /api/capabilities reports a key (the key reaches
// the browser at run time, never in the bundle). Session replay is off: screens show transcripts
// and private notes.

type PostHog = typeof import('posthog-js').default;

let ph: Promise<PostHog> | null = null;

/** Start PostHog once; a no-op when `config` is null. */
export function initAnalytics(config: { key: string; host: string } | null): void {
  if (!config || ph) return;
  ph = import('posthog-js').then(({ default: posthog }) => {
    posthog.init(config.key, {
      api_host: config.host,
      person_profiles: 'identified_only',
      capture_pageview: 'history_change',
      disable_session_recording: true,
    });
    return posthog;
  });
}

export function identifyUser(id: string): void {
  void ph?.then((p) => p.identify(id));
}

/** Forget the user (sign-out); resolves once done so a reload right after loses nothing. */
export async function resetAnalytics(): Promise<void> {
  await ph?.then((p) => p.reset());
}
