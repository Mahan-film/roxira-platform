# Hub restart guide (new Claude account, new Mac user or new machine)

Use this when the owner switches Claude account, macOS user or computer. Everything the hub
needs is in git or in the owner's own secrets folder. Nothing depends on one Claude account.

## 1. What lives where

| Thing | Where | Account-bound? |
|-------|-------|----------------|
| Shared map: machines, accounts, stack, flows, plan | `docs/hub/SYSTEM_OVERVIEW.md` (read this first) | no (git) |
| Rules for every agent | `CLAUDE.md`, `AGENTS.md`, `docs/agents/LESSONS.md` | no (git) |
| Current state and plan | `docs/README.md` (index), `docs/STATE.md`, `docs/STRATEGY_NOW.md`, `docs/FACTORY.md`, `docs/ARCHITECTURE.md` | no (git) |
| Hub memory (decisions, owner feedback, traps) | `docs/hub/memory/*.md` (scrubbed copy) | no (git) |
| Box hub rules + full brief (Linux laptop) | `docs/hub/BOX_HUB_CLAUDE.md`, `docs/hub/BOX_HUB_MASTER_BRIEF.md` | no (git) |
| Work queue | GitHub issues with `lane:Lx` labels; WAVE comments on #592; agent bridge #965 | no (GitHub) |
| Research | `docs/strategy/research/*_RAW.md` + digests (`R18`, `R20`, ...) | no (git) |
| Secrets | `~/Secrets/roxira/roxira.env` on the owner's Mac (never in git) | macOS user |
| Production SSH | `~/.ssh/config` alias `roxira-prod` (install: `scripts/ops/install_ssh_alias.sh`) | macOS user |
| GitHub CLI login | `gh auth status` (accounts `mahan-films` and `mahansudo`) | macOS user |

## 2. New Claude account, same Mac user

Nothing to move: Claude Code keeps `~/.claude/` (memory, settings) when you log in with another
account. Log in, open the repo, and say: "Read docs/hub/HUB_START.md and continue."

## 2a. Switching the Mac's Claude account
Done on 2026-11-21 (the old procedure is in git history). Rule that stays: before logging out, merge all hub work and run
`python3 scripts/dev/hub_memory.py export`; claude.ai chats, artifacts and routines do not move between accounts, git does.

## 3. New Mac user or new Mac

```bash
git clone https://github.com/Mahan-film/roxira-platform.git ~/Developer/roxira-platform
cd ~/Developer/roxira-platform && python3 scripts/dev/hub_memory.py restore
gh auth login            # mahan-films (owner) first, then mahansudo if needed
bash scripts/ops/install_ssh_alias.sh
```

Then copy `~/Secrets/roxira/` from the old user or machine by hand (USB or password manager), with
mode 700/600. Never send it through chat, email or git. In git, memory notes show IPs and phone
numbers as `<ip>` and `<phone>`. The real values are in the SSH config and the secrets folder.

A new macOS user also loses the per-user launchd jobs `ir.roxira.*` (`~/Library/LaunchAgents`:
backup-pull, reposync, lawwatch, diskguard, mac-cleanup, iranrelay, team-status, llm-tunnel, fleet).
Copy the plists from the old user, fix the paths, and run `launchctl bootstrap gui/$(id -u) <plist>` for each.

## 4. First prompt for the new hub

```text
You are the Roxira main hub on this Mac: chief architect, planner and general manager of the
project. First run: bash scripts/dev/auto_handoff.sh --all  (live GitHub, box, prod and domain
facts; they beat every doc). Then read docs/STATE.md, the newest entry at the bottom of
docs/progress.md, docs/hub/SYSTEM_OVERVIEW.md and docs/agents/LESSONS.md. Reply to me in
Persian. Continue with the "Next steps (hub)" in docs/STATE.md, delegating bulk work to the
Antigravity lanes (WAVE on #592), the laptop (#965) and cheap subagents. At the end of the
session run the handoff skill (.agents/skills/handoff).
```

## 5. Keeping the copy fresh

At the end of a session (or in `/handoff`), the hub runs:

```bash
python3 scripts/dev/hub_memory.py export && git diff --stat docs/hub/memory
```

and commits the result in a small docs PR. The export refuses files with key patterns and
replaces server/LAN IPs and phone numbers. The repo is public, so read the diff before pushing.
