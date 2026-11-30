---
name: handoff
description: Save this session's state so a fresh session (any agent, any model) can continue. Use when the context is about 60% full, a workstream finishes, before switching agents, or when the owner says "handoff", "new chat" or "انتقال به چت جدید".
---

Continuity has three layers. Keep each one in its place:

| Layer | What | Where | Who writes |
|---|---|---|---|
| Live facts | main, CI, PRs, merge queue, box, prod, domains | `scripts/dev/live_state.py` (generated, never stale) | nobody: run it |
| Current truth | rules, priorities, open decisions, next steps | `docs/STATE.md` (under 100 lines, replace, never append) | the hub at each handoff |
| Journal | what this session did and why | newest entry at the bottom of `docs/progress.md` | every session that changed something |

Steps:

1. `git fetch`, then work in your own worktree on a branch from `origin/main`.
2. Run `python3 scripts/dev/live_state.py --all` (the Mac hub; others without `--all`). Use its numbers, not memory.
3. Update `docs/STATE.md`: replace outdated lines, keep it under 100 lines, change the "Last update" line. Point-in-time numbers (PR counts, disk %) belong in the journal, not in STATE.
4. Append one entry to `docs/progress.md` with its template: what changed (PR numbers), why, follow-up.
5. If a fact in `docs/SYSTEM_MAP.md` or `docs/hub/SYSTEM_OVERVIEW.md` turned out wrong, fix that line in the same PR.
6. Hub only: `python3 scripts/dev/hub_memory.py export` and read the diff (public repo).
7. If you stop on an open PR, post the Handoff block from `.github/pull_request_template.md` as a PR comment.
8. Open a docs-only PR. Never save secrets, keys, IPs or transcripts anywhere.
9. Give the owner this block for the next session:

```
Continue the Roxira project. First run: bash scripts/dev/auto_handoff.sh --all
Then read docs/STATE.md and the newest entry of docs/progress.md.
Role: <main hub | box hub | lane Lx>.
Last session ended at: <one line>. Next step: <one line>.
Open PRs to check: <#...>. Do not redo merged work.
```
