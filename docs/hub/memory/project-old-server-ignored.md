---
name: project-old-server-ignored
description: "Owner says ignore the old server <ip> (unpaid, not needed); API keys mostly have no paid balance"
metadata:
  node_type: memory
  type: project
  originSessionId: 8076df12-9f03-479d-8c5b-a1d43e80a3c2
  modified: 2026-11-23T05:13:01.860Z
---

Owner statement 2026-11-23: the old server (<ip>, alias roxira-old) is of no further interest; its bill was not paid. Do not spend time on its decommission checklist or on reaching it. Also, the paid API key balances have not been topped up for a long time, so only free tiers really work.

**Why:** unpaid host will lapse on its own; owner wants effort on the product and hardening.
**How to apply:** skip old-server steps in docs/ops/OLD_SERVER_DECOMMISSION.md; assume free tiers first ([[feedback-cheap-models-no-gemini-pro]]). The 2026-11-22 hardening state: key root@427591 removed from prod authorized_keys, email offsite backup set to off; sshd/ufw/key removal still waits for a verified Rescue console.
