---
name: feedback-secret-relay-and-single-hub
description: "Secrets move only by clipboard relay (never files on Desktop, never AirDrop to Linux); only one Mac hub chat acts; Mac hub never administers the box"
metadata:
  node_type: memory
  type: feedback
  originSessionId: 3b7244a1-3793-440f-8dee-28aa906d13d0
  modified: 2026-11-21T17:06:46.968Z
---

A hub chat wrote the box-lanes key to ~/Desktop (iCloud may sync it), suggested AirDrop (does not work with Linux) and SSHed to the box. Rule from the owner's side (2026-11-21):

- Move a secret only with the clipboard relay: Mac `ssh roxira-prod '... | cut -d= -f2-' | pbcopy`, then on the box `read -rs` into an env file (mode 600), then `pbcopy </dev/null`. Never write it to Desktop/Documents/repo, never print it.
- Only ONE Mac hub chat acts (merges, desk dispatch, production writes); other chats read only. The newest handoff decides.
- The Mac hub does not administer the Linux box or SSH into it; GitHub (#592, #965) is the control plane.
- Production writes need the owner's explicit sentence. Do not rotate a key again unless it was exposed.

**Why:** the new hub chat read an old STATE.md and did out-of-role work.
**How to apply:** read docs/STATE.md "Hub discipline" first; keep it current; see [[project-ci-box-and-phone-stack]].
