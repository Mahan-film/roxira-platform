---
name: feedback-cheap-parallel-agents-and-merge-check
description: "Owner wants many parallel agents but only cheap models (Haiku 5.5, Sonnet 5.5); before any merge read every comment newer than the head and get the owner's sentence for protected paths"
metadata:
  node_type: memory
  type: feedback
  originSessionId: 236615cc-fb53-4e00-ad19-93f3093a47f2
  modified: 2026-11-22T16:19:55.156Z
---

When fanning out, set every subagent to Haiku 5.5 or Sonnet 5.5 (owner, 2026-11-22). The main chat plans and reviews; Antigravity lanes get the bulk building through a WAVE on issue #592.

**Why:** cost, and because #1197 (auth plus migration) was merged by the hub on 2026-11-21 on a desk "no blocker" while a hub re-review at the same head said blocker; it was live about 17 hours until #1259 removed the routes.

**How to apply:** a merge is a production write (autodeploy). Check all comments newer than the head commit, job-level CI and the Held list; migration, auth, payment, deploy, workflow and nginx need the owner's explicit sentence for that PR, general "full authority" is not enough. Use `scripts/dev/hub_merge.py` (row #1282) once it is merged. Related: [[feedback-mac-hub-never-touches-box]], [[feedback-hub-delegation]].
