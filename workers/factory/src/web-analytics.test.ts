import { describe, expect, it } from 'vitest';
import { posthogOptions } from '../web/src/posthogOptions.ts';

describe('web analytics options', () => {
  it('capture page views only: no autocapture, heatmaps, clicks, replay or exceptions', () => {
    expect(posthogOptions('https://ph.test')).toEqual({
      api_host: 'https://ph.test',
      person_profiles: 'identified_only',
      capture_pageview: 'history_change',
      disable_session_recording: true,
      autocapture: false,
      capture_heatmaps: false,
      rageclick: false,
      capture_dead_clicks: false,
      capture_exceptions: false,
    });
  });
});
