---
name: status
description: Lists the agent factory's leads on this machine - each lead's feature, card lane on the Factory board, whether its tmux session is alive, when it last checked in, and its folder - and summarises them. Use when the person asks which factory leads are running, how the leads or cards are doing, what the factory is working on, or types /agent-factory:status. Not for starting the factory (use orchestrate) or stopping leads (use stop).
---

# Factory status

1. Find the orchestrator's folder `ORC`: this session's working folder (`pwd`) when
   `node "${CLAUDE_PLUGIN_ROOT}/scripts/orchestrator-state.mjs" <that folder>` prints
   `"role":"orchestrator"`. Otherwise ask the person for the folder where they run the factory
   (`factory.mjs start`). Never open `.claude/agent-factory.local.md` itself: it holds the
   orchestrator's key, and the script prints everything but the key.
2. Run:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/status.mjs" <ORC> "${CLAUDE_PLUGIN_DATA}"
   ```

   Each line is `<feature>  <lane>  lead:<state>  tmux:<alive|gone>  seen:<age>  <lead folder>`, or
   `No leads.` `lead:` is the lead's own state: `active`, `parked` (its PR was closed), `retired` (a
   person removed it, or it left after its merge) or `?`. A lane of `?(<code>)` means Factory couldn't say (`not_found`: the card is gone;
   `unavailable`: Factory can't be reached; `unauthenticated`: the plugin's token is missing or
   wrong).
3. Show the lines as a short table, then at most three lines of what needs attention:
   - `blocked` cards wait for a person: the reason is on the board.
   - `lead:active` with `tmux:gone`: the lead crashed, was stopped or waits for trust; the
     factory program relaunches it within 30 minutes while it runs, unless the factory was stopped
     (then starting it again resumes it; `/agent-factory:orchestrate` shows the command). `lead:parked` and `lead:retired` leads are never
     relaunched.
   - `seen:` older than a few minutes on a running lead: its monitor can't reach Factory.
   - To watch a lead: `tmux attach -t af-<feature>` (detach with `Ctrl-b d`).

Change nothing: no tool calls that write, no relaunches.
