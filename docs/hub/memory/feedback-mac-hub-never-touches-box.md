---
name: feedback-mac-hub-never-touches-box
description: "Mac hub never administers the Linux box or SSHes to it; key delivery is clipboard relay only, never files/AirDrop"
metadata:
  node_type: memory
  type: feedback
  originSessionId: fc34e0d3-c744-43c1-b8e9-a8583b4d4353
  modified: 2026-11-21T17:03:37.735Z
---

The Mac hub is strategist/reviewer/merger only. It does not administer the Linux box, does not SSH from the Mac to it, and GitHub (#592 HUB -> BOX notes, #965 ASK-HUB) is the control plane.

**Why:** 2026-11-21 I wrote the box-lanes key to ~/Desktop (iCloud may sync it), suggested AirDrop (does not work with Linux) and tried SSH to the box. Owner said I misunderstand the infrastructure; read current docs (origin/main STATE.md, hub briefs, full #592 notes) before acting and ask questions first.

**How to apply:** Deliver secrets only by the clipboard relay in the HUB -> BOX note (ssh prod | pbcopy; box read -rs; pbcopy </dev/null). Never write a secret to a file on the Mac. Rotate only the one alias (`virtual_keys.py --rotate box-lanes`). Read `git show origin/main:docs/STATE.md` after fetch, not the worktree copy. Related: [[feedback-antigravity-owner-relay]].
