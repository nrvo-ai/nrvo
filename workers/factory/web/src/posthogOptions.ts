// The posthog-js init options (kept apart so a test can import them).

/** posthog-js options: page views only. Screens show transcripts and private notes, so nothing
 * that reads the page (autocapture's element text, heatmaps, clicks, replay) is on. */
export const posthogOptions = (host: string) => ({
  api_host: host,
  person_profiles: 'identified_only' as const,
  capture_pageview: 'history_change' as const,
  disable_session_recording: true,
  autocapture: false,
  capture_heatmaps: false,
  rageclick: false,
  capture_dead_clicks: false,
  capture_exceptions: false,
});
