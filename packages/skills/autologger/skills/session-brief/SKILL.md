---
name: session-brief
description: Write an editor's, producer's or social brief for one AutoLogger session (rundown, highlights and clip candidates with timecodes, logged problems such as audio issues or retakes, follow-ups), returned in chat. Read-only. Use for post-show notes, edit notes, show-notes drafts or "summarize this session". Not for a saved recap page in the wiki (use `autologger:show-wiki`) or questions across many sessions (use `autologger:ask`).
argument-hint: "[session] [audience: editor|producer|social]"
---

# Session brief

**This skill is read-only.** It changes nothing in AutoLogger: it reads a session and returns the
brief in chat. Don't call any write tool. If the user wants it saved, offer `autologger:show-wiki`
for a recap page.

## Gather

- `sessions_get`: title, status, `frameRate`, `startOffsetFrames`, and `categories` (button ids).
- `events_list` (compact rows `{ id, atSec, category, message }`). For problem buttons, a second
  `events_list` with their `categoryIds` and `compact: false` adds each event's `value` (e.g.
  which mic an audio issue was on).
- `topics_list`.
- `transcript_text {format: "compact", stampEverySec: 0}`, once (~25-minute `fromSec`/`toSec`
  pages for long sessions); timecodes from the `[@seconds]` stamps.
- `dashboards_list` if there are dashboards with useful numbers.

No turns: the text says why. An empty transcript with status `done` is final: brief from events
and topics only. A failed transcription: say so in the brief.

## Write

Adapt to the audience the user names (default: editor).

- **Rundown:** topics in order with start times and one line each.
- **Highlights / clip candidates:** 3–8 moments with `HH:MM:SS`–`HH:MM:SS` ranges and why they
  work (quote the best line).
- **Problems:** events on problem buttons (audio issues, retakes, bleeps) with times and the
  operator's notes, so the editor can jump to them.
- **Follow-ups:** things promised or left open in the conversation.
- **Social** audience: 3 short post drafts with timecodes for the clips.

Timecodes: when the user works in NLE timecode, put times on the session clock
(`startOffsetFrames`, `frameRate`); otherwise session time from the `@seconds` stamps. Check each
quoted line against the transcript you read before handing the brief over.

If a tool was missing, failed or cost far too many calls, file it with `autologger:report-issue`
at the end and list the issue links.
