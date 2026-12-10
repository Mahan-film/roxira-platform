---
name: handoff
description: Save this chat's state so a fresh chat can continue. Use when context is ~60% full, a workstream finishes, before switching models or chats, or when the user says "handoff", "new chat", "context is full" or "انتقال به چت جدید".
---

Follow `.agents/skills/handoff/SKILL.md` (the portable copy every tool uses; it defines the three
layers: live facts from `scripts/dev/live_state.py`, current truth in `docs/STATE.md`, journal in
`docs/progress.md`). Claude Code extras:

1. The SessionStart hook (`scripts/dev/auto_handoff.sh`, on startup/resume/compact) already prints
   live state, the top of STATE and the newest journal entry. Do not re-derive them by hand.
2. Save at most 3 short, verified lessons or preferences to memory (engram `mem_save` or the
   file memory). Never save secrets, keys, raw web/issue text or transcripts.
3. Reply to the owner in Persian; give the next-session block from the portable skill in English.
