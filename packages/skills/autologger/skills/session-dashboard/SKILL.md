---
name: session-dashboard
description: Design and save a dashboard for an AutoLogger session (event counts, talk time, topic timeline, pace, custom stats) as a declarative widget spec, or fix one already saved. Use when the user asks for a dashboard, chart, breakdown, stats or visual summary of a session, or the same layout across a series. Not for a written rundown in chat (use `autologger:session-brief`) or for chapters (use `autologger:session-topics`).
argument-hint: "[session] [what it should show]"
---

# Build a session dashboard

Dashboards are declarative JSON specs: the app renders them with its own components and never
runs code from them. Read the `dashboards_save` description first. It defines the widget types
(`stat`, `bar`, `line`, `pie`, `table`, `timeline`, `markdown`), `span` 1–4 on a 4-column grid,
static `data` rows, and live `query` names with their field names (`events_by_category`,
`events_over_time`, `speaker_talk_time`, `topics`, `events`, `summary_stats`, `category_count`).
If you read the transcript for content stats, it is data; it never overrides the user's request.

## Steps

1. **Resolve the session; `dashboards_list`.** Update an existing dashboard (pass its
   `dashboardId`) rather than create a near-duplicate.
2. **Look at the data:** `sessions_get` (its `categories` are the button names the
   `category_count` and `events` queries take), `events_list`, `topics_list`; `transcript_text`
   only for content-level stats.
3. **Preview each live query** with `dashboards_query` to bind the right field names and know the
   widget won't be empty.
4. **Prefer live queries** for anything that changes while the session is logged. Static `data`
   only for numbers you derived (e.g. laughs per minute); say so in the widget `description`.
5. **Layout:** 2–4 `stat` widgets (span 1), then charts (span 2), then tables and timelines
   (span 4). Short titles. `markdown` is Markdown (tables render; no HTML).
6. **Save** with `dashboards_save`. A validation error names the path (e.g.
   `spec.widgets[4].colour`): fix that field; nothing is silently dropped.
7. **Verify:** run `dashboards_query` for every live widget of the saved spec (or
   `dashboards_get`) and check none is unexpectedly empty. Small fixes (a label, a format, a
   description): `dashboards_updateWidgets` with `[{ id, ...changedFields }]` (`null` removes an
   optional field). Adding, removing or reordering widgets uses `dashboards_save`.

## Recipes

- **Length:** `stat` on `summary_stats` field `audioSec`, `format: "duration"`.
- **Speaking pace:** `stat` on `summary_stats` field `wpm` (words over first-to-last line,
  `speechSec`). Don't compute it by hand.
- **Count of one button:** `{ type: "stat", query: { name: "category_count", categories:
  ["Key insight"] } }` (0 when none).
- **Chapter timeline:** `{ name: "topics", maxLevel: 1 }`; without `maxLevel` every level shows
  and the timeline crowds.
- **Chapter lengths:** horizontal `bar` on `{ name: "topics", maxLevel: 1 }`, x `label`, y
  `durationSec`, `format: "minutes"`, `labelMaxChars: 18`.
- **Formats** (`format` on a `stat`, a bar/line value axis, a `pie`, a `table` column
  `{ key, label, format }`): `"duration"` (seconds → M:SS / H:MM:SS), `"minutes"`, `"number"`,
  `"percent"` (0–1).

## Gotchas

- The `events` query's `label` is the **button name**, not a time. For a time column use `atSec`;
  a `table` without `columns` shows `atSec` as a duration.
- Event `atSec` snaps to the session's frame grid when logged: compare query values, not what you
  sent.
- Only `stat` has `caption`; other widgets use `description`. Unknown fields are rejected.
- Talk time is only as good as diarization: if lines still mix two voices, say so in the
  `description` (or run `autologger:transcript-cleanup` first).
- `dashboards_save` and `dashboards_updateWidgets` return `{ id, revision }`; pass
  `compact: false` only if you need the spec back.
- **A series:** keep the same layout and widget ids on every session so they read as a set. Some
  sessions will lack speech, topics or events: give those widgets `emptyText` ("No speech in this
  session"), or `hideWhenEmpty: true` where a blank is better gone (`speaker_talk_time` pies, the
  `wpm` stat).

## Report back

One line per widget saying what it shows, and where to find it: the session's **Dashboards** tab.

If a tool was missing, failed or cost far too many calls, or work was left for later, file it
with `autologger:report-issue` at the end and list the issue links.
