---
title: Story cuts (design)
section: developers
order: 38
description: Design for turning a long recording into a short video with a story — what editors and the fan site need from AutoLogger, the signals that say what people watch, the story layer and cut planner, what the wiki keeps and drops, and the Shorts and retention test set built first.
---

# Story cuts (design)

Status: design, 2026-12-11. Step 1 is built: the [clip eval](/docs/developers/clip-eval) (Shorts matched to their source ranges, and today's clip candidates scored against them); retention is not in it yet. Nothing else is built.

## The jobs

AutoLogger's knowledge graph grew as a wiki of entities: a recap per session, then people,
running bits and topics shared across sessions. That structure was modelled, not asked for. The
two jobs it has to serve are:

1. **Story cuts for editors.** Take a 2-hour-plus recording (sometimes several) and turn it into
   a 10–20 minute video that holds together — one thread, setups that pay off, no dead air —
   "something people want to watch". An agent either follows a brief ("make it about X") or
   proposes cuts. Editors get a **timeline they refine in their editing tool** (multi-camera
   footage: they choose angles; we give in and out points), and a rendered preview.
2. **Content for a fan site.** Clips, episode pages, cast and crew profiles, storylines that run
   across episodes, next to paid content and specials.

Neither job reads running-bit or topic pages, and neither needs clusters of pages.

## What we learned from the current wiki

Measured on a 60-episode comedy podcast's wiki built by the `knowledge-graph` skill (128 pages):

- **Entity pages are not one-offs** (every bit and topic cites 2+ episodes; on average 10), but
  many are artificial groupings: a fixed segment of the format filed as a running bit (cited in
  52 of 60 episodes), the show itself as a topic (cited in all 60), other shows and a person
  filed as topics, and one storyline split into a bit and a topic.
- **The good topic pages are storylines**: one story told across episodes, with dated beats.
- **Communities (Study's `wiki.communities`) find little structure** in a show wiki: modularity
  0.12–0.26 (0.3 and up is clear structure), with groups that partly follow episode order and
  the hosts. Clustering only people, bits and topics, with episodes as ties, was no better. A
  port of Study's themes was built and dropped.
- **People pages earn their place** as cast and crew profiles (and for aliases and identity), not
  as graph hubs.

## Principles

- **Time ranges are the unit, not pages.** A cut is an ordered list of ranges. Stories, beats and
  scores are data on a session's timeline that a planner queries; pages are what fans read.
- **Measure what people watch.** Audience retention and the moments a human editor chose beat
  any guess from the transcript. Every step below is scored on the test set first.
- **Editors finish the cut.** We propose structure and cut points; the editing tool stays where
  angles, pacing and polish happen.

## Signals

| Signal             | Source                                                             | What it says                                                      |
| ------------------ | ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| Audience retention | YouTube Analytics (channel owner's OAuth, `yt-analytics.readonly`) | where viewers stay, rewatch or leave, at 100 points along a video |
| Shorts             | the channel's Shorts, matched to their source ranges               | moments a human editor chose, with their views                    |
| Comment timestamps | `media_importComments`, `comments_list {groupBy: "hotspot"}`       | moments viewers point at                                          |
| Laughter, energy   | transcript and audio (stt)                                         | where the room reacts                                             |
| Story structure    | the story layer (below)                                            | what is self-contained, what sets up what                         |

Retention for a 2-hour video comes as 100 points (one per ~70 s): coarse, so it scores stories
and stretches, not single lines.

## Build order

### 1. Test set (built: the clip eval)

Before changing anything, score what exists.

- **Shorts → source ranges.** List the channel's Shorts (yt-dlp), get each one's words (YouTube
  captions, or stt on its audio), and find the range of an imported episode it was cut from by
  aligning its words with the episode transcripts. A Short may join several ranges; each match
  keeps its alignment score, and low scores are dropped, not guessed.
- **Retention.** Per episode, the 100-point retention curve, once the channel owner grants
  read-only analytics access.
- **Metrics.** For each episode with Shorts: recall@k of the Shorts' ranges in a system's
  proposed moments (overlap within a tolerance, as the [retrieval eval](/docs/developers/retrieval-eval)
  scores ranges), weighted by the Shorts' views; mean retention over a system's top-k ranges
  relative to the episode's mean.
- **Baselines.** `moments_highlights`, comment hotspots, and the recaps' `## Iconic moments`.
- **First result** (60 episodes, 249 Shorts): today's clip candidates contain a third of the
  Shorts in their top 10 (0.33), against 0.22 for random ranges of the same lengths.

The set quotes show content, so it lives with the private eval data, not in this repo; the
scripts and this method live here.

### 2. Story layer

Per session: the self-contained stories (start, end, a logline), their beats (setup, build,
payoff), callbacks between stories, dead air, and a watchability score from the signals above.
Structured session data (like topics, which already have levels), not wiki pages, so a planner
can query it; written by an agent over MCP, never by the app (apps never call an LLM).

### 3. Cut planner

A brief (or "propose 3 cuts") in; out, an ordered list of ranges trimmed at word boundaries, each
with a reason, rendered through `compilations.create` and exported as a timeline for the editing
tool. Several recordings: the same plan across sessions.

### 4. Site layer

Episode recaps, cast profiles (a skill writes them from a person's appearances), and storylines
across episodes (the useful part of today's topic pages, with a timeline), feeding the site's
content system.

## What stops

- Running-bit and topic pages in the `knowledge-graph` build, once storylines cover the useful
  ones. Recaps and people stay until the story layer and profiles replace what they do.
- Theme pages and communities for AutoLogger.

## Open questions

- **Editing setup.** Which tool (Premiere, Resolve), and do editors cut from the camera or
  recorder files or from the published upload? Does that footage's timecode match the clock
  AutoLogger logs against? This decides the export format (FCPXML, EDL or OpenTimelineIO) and
  whether our times line up with their media.
- **Rights.** Which recordings may be cut or published where (paid content, specials).
- **Short-form.** Shorts are 30–60 s and vertical; the story cut is 10–20 min. Shorts measure
  moment choice, not story continuity: a long-form ground truth (full highlight edits, if any
  exist) would test continuity.
