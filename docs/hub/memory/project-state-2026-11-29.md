---
name: project-state-2026-11-29
description: "State 2026-11-29 — CI box was offline 11-26 06:51 to 11-28 ~21:25 UTC; hub drained 34 verified PRs via the GitHub merge queue from the Mac"
metadata:
  node_type: memory
  type: project
  originSessionId: a1ed5a27-b7d7-43ba-bcd1-21168bea5501
  modified: 2026-11-28T21:36:23.143Z
---

Full-system read 2026-11-29 (read-only):
- No merge to main since 2026-11-26 06:06 UTC (#1549). 98 open PRs: 53 CLEAN, most labelled `merge-queue` with desk `no blocker` at head.
- Cause: the Linux CI box `roxira-ci` (<ip>) is offline. All 7 self-hosted runners offline; `CI_BOX_HEARTBEAT` stopped 2026-11-26 06:51 UTC; box merge gate (the only merger) is down. Box last posted on #965 on 2026-11-23. Lanes last posted on #592 on 2026-11-26 05:54.
- Hosted workflows still run (review desk 2h cron, uptime, CI schedule) and main CI is green.
- Prod srv1: HEAD 23755001 = origin/main, autodeploy "skipped" (nothing new), 20 containers healthy, disk 75% (was 65% on 11-25), swap 4.0 GB used. Twenty CRM containers still running though docs call it retired.
- All 3 domains 200 via Cloudflare; TLS until 2027-01-02 (ghazihoushmand.ir), 01-17 (roxira.net), 01-20 (roxira.ir).
- Gemini audit 2026-11-25 actions: merged #1484 #1471 #1481, crawl4ai removed; still open #1509 #1514 #1517 #1519 #1521 #1495 #1498 #1529.

- Resolution 2026-11-28: box came back ~21:25 UTC (old gate config, no B1 globs); hub ran the real gate in dry-run on the Mac (34 pass), canary #1504 merged on hosted runners, rest in batches of 5 via a scratch drain script. Continuity v2 (live_state.py + SessionStart hook) shipped in a docs PR.

**Why:** next hub needs to know the merge jam is a dead box, not review or CI.
**How to apply:** first check runners/heartbeat (`gh api repos/Mahan-film/roxira-platform/actions/runners`); owner must power the box back on, or the hub merges under blanket authority ([[project-owner-decisions-2026-11-26]]). See [[project-state-2026-11-16]].
