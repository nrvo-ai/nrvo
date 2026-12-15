---
title: Clip eval
section: developers
order: 39
description: Measure how often AutoLogger's clip candidates contain the moments a show's editors cut into YouTube Shorts — Shorts matched to their source ranges in episode transcripts, recall@k against random ranges of the same lengths, compared with a baseline.
---

# Clip eval

`apps/autologger/server/scripts/clip-eval.ts` measures how well AutoLogger proposes clips, using
the clips a show's own editors chose: its YouTube Shorts. It is step 1 of the
[story cuts design](/docs/developers/story-cuts). Run it before and after changing how clip
candidates are found (`moments.highlights`, and the story layer when it exists), and keep a
change only when recall does not drop.

## How it works

1. **fetch** lists the channel's Shorts (newest first, back to `--since`) and saves each one's
   metadata (title, upload date, views, length) and English captions with yt-dlp. Age-restricted
   Shorts need `--cookies` (a cookies.txt of a signed-in account); without it they are skipped
   and listed.
2. **match** finds where each Short was cut from. It reads the show's episode transcripts with
   word timings (`transcript.get`, cached in `<dir>/.transcripts`) and aligns the Short's
   caption words with them by shared word trigrams (trigrams seen more than 40 times across the
   episodes don't vote). Hits that move forward through one episode together form a range; a gap
   of more than 25 words starts another (a jump cut), so a Short joined from several stretches
   gets several ranges. A Short comes from one episode: runs in other episodes, and runs more
   than ~1,500 words from its main one, are stock phrases (an outro) and are dropped. It counts as
   matched when its ranges explain at least 25% of its trigrams; Shorts from the same channel's
   other shows score under 20%, matched ones mostly above 50%. A Short posted before its episode
   aired is a promo the hosts played on the show, not a cut from it, and is left out.
3. **score** asks `moments.highlights` for each episode's top 20 candidates, comments only
   (`highlights`) and with the wiki's best moments added (`highlights+wiki`), and reports, for
   k = 3, 5, 10 and 20:
   - **recall@k**: the share of Shorts that a top-k candidate overlaps (within `--tolerance`
     seconds, default 5);
   - **viewRecall@k**: the same, each Short weighted by its views;
   - **minutes@k**: the minutes of an episode the top k cover — long candidates find Shorts
     easily, so read recall next to it;
   - each system's **random** row (episode length from the session's audio, else `episodeSec`, where the transcript ends): its own candidates moved to random places in the episode
     (200 seeded runs), the recall that length alone buys.

An episode yields a handful of Shorts out of many good moments, so recall well below 1 can still
be a good system: compare with the random row and the baseline, not with 1.

## Test set

One JSON object per line, written by `match`:

```json
{
  "id": "<YouTube id>",
  "title": "…",
  "uploadDate": "2026-11-05",
  "views": 40836,
  "durationSec": 65,
  "cover": 0.71,
  "daysAfterEpisode": 1,
  "showId": "shw_…",
  "episode": "884",
  "episodeSec": 6786,
  "ranges": [{ "startSec": 783.22, "endSec": 812.48 }]
}
```

Sets from a real show quote its content and name its server's ids: keep them, with their
baseline, out of this repo, next to your dev data.

## Run

Start the dev stack and create a token (`nrvo-dev:mcp-check` → Get a token) for an account that
can read the show. From `apps/autologger/server`:

```bash
node scripts/clip-eval.ts fetch --channel https://www.youtube.com/@Channel \
  --since 2025-09-01 --dir ~/evals/shorts
export AUTOLOGGER_TOKEN=alp_…                 # never commit or print it
node scripts/clip-eval.ts match --dir ~/evals/shorts --show <showId> --out ~/evals/shorts.jsonl
node scripts/clip-eval.ts score --shorts ~/evals/shorts.jsonl --out ~/evals/clip-out \
  --write-baseline ~/evals/clip.baseline.json   # the first time
node scripts/clip-eval.ts score --shorts ~/evals/shorts.jsonl --out ~/evals/clip-after \
  --baseline ~/evals/clip.baseline.json         # after a change
```

`score` caches candidates in `<out>/cache.json` per server, system and session: a re-run with the
same `--out` re-scores without calling the server (`--refresh` calls it again). With
`--baseline` it exits 1 when recall@10 of a system falls more than `--max-drop` (default 0.03)
below the baseline; exit 2 is bad input, a failed call, or a baseline for another set or
tolerance.

## First results

60 episodes of a weekly comedy podcast (2025-09 to 2026-11), 249 Shorts (5 age-restricted ones
skipped), first measured 2026-12-11:

| System               | recall@3 | recall@5 | recall@10 | recall@20 | minutes@20 |
| -------------------- | -------- | -------- | --------- | --------- | ---------- |
| `highlights`         | 0.10     | 0.18     | 0.33      | 0.39      | 9.3        |
| random, same lengths | 0.08     | 0.13     | 0.22      | 0.29      | 9.3        |
| `highlights+wiki`    | 0.11     | 0.18     | 0.35      | 0.56      | 14.7       |
| random, same lengths | 0.09     | 0.14     | 0.26      | 0.41      | 14.7       |

Today's candidates beat random placement by about 10–15 points: most moments the editors cut
into Shorts are not among them. Shorts measure which moments an editor picks (they go up 0–2
days after an episode, mostly before comments arrive), not what viewers watch longest; audience
retention will be a second measure when it is available.
