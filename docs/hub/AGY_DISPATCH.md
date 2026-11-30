# Headless Antigravity lane dispatch

`scripts/dev/agy_dispatch.py` lets the main hub run Antigravity lanes itself through
`agy -p` (headless), instead of the owner pasting prompts into app chats. The owner
approved this on 2026-11-29. Python stdlib only.

## What it does

- Reads the lane prompt blocks (`LANE = <ID>.`) from `docs/owner/ANTIGRAVITY_8_CHATS_FA.md`.
- Replaces the `START: cd ~/Developer/roxira-platform && git checkout main && git pull.`
  sentence with a "you are already in a fresh worktree" start, and appends a HEADLESS RUN
  paragraph (nobody can answer questions; finish with the REPORT on issue 592 and then
  `ROUND DONE` or `QUEUE EMPTY`).
- Creates a detached worktree of `origin/main` per run, named `agy-<LANE>-<UTC mmddHHMM>`,
  under `$ROXIRA_WT_ROOT`, else `/Volumes/ssd/roxira-work/wt` if it exists, else `~/Developer/rx-wt`.
- Runs `agy -p ... --mode auto --dangerously-skip-permissions --output-format json` with the
  worktree as cwd, parses the JSON, and appends a row to `~/Library/Logs/roxira-agy/summary.tsv`
  (ts, lane, model, status, duration, turns, tokens, end marker: ROUND DONE / QUEUE EMPTY / BLOCKED / none).
- Removes the worktree only if it is clean and has no commits missing from any remote branch;
  otherwise keeps it and says so.
- Logs: `~/Library/Logs/roxira-agy/<LANE>-<ts>.{prompt.txt,json,agy.log,err}`.

## Commands

```bash
python3 scripts/dev/agy_dispatch.py --round                 # P1 alone, then L5 L1 L7 L9 L10 L11 L8 in parallel
python3 scripts/dev/agy_dispatch.py --lanes L5,L2           # chosen lanes
python3 scripts/dev/agy_dispatch.py --lanes L5 --dry-run    # print worktree, model, prompt head/tail; runs nothing
python3 scripts/dev/agy_dispatch.py --status                # last 20 summary rows, live locks, kill switch
```

Options: `--model <id>` overrides every lane; `--parallel N` (default 8, max 8);
`--timeout-min` (default 150).

Default models: P1, L1-L5, L8 use `gemini-4-hydrogen-high`; L6, L7, L9-L12 use
`gemini-3.8-flash-high`. `agy models` lists the ids available.

## Kill switch and locks

- `touch ~/.roxira-agy/KILL` stops everything: the tool refuses to start, and checks again
  before each lane and each phase. Remove the file to allow runs again. Lanes already running
  finish on their own; stop them by hand if needed.
- `~/.roxira-agy/<LANE>.lock` holds the pid of the dispatcher, so one lane never runs twice
  at once. Locks whose pid is gone are removed automatically.

## Rules

- App chats and headless runs must never take the same lane at the same time. Before a
  headless run, close the matching app chat (or skip that lane).
- A headless result is not trusted: every PR it opens is still reviewed by the desk and the hub.
- The tool prints only the summary row and worktree decision. Prompts and the agy response are
  in the log directory. Never put secrets in a prompt.
