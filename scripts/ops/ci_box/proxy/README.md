# Proxy v2 on roxira-ci (sing-box urltest)

Why: on 2026-11-26 the box's single proxy upstream died (DoH timeouts) and the box was cut off for 2.5 days,
with alerts stuck on the same path. Proxy v2 is the main hub's Mac design: one local sing-box with a
`urltest` group over the existing upstream (`primary`, converted from the Xray client config) and a
Hysteria2 upstream (`hy2`: salamander obfs, port hopping, BBR). A dead upstream fails over in about a minute.

Unchanged for everything else on the box:
- the same local ports: HTTP+SOCKS on 127.0.0.1:10809 and 127.0.0.1:10808;
- the same user `xray`, the one the egress lock lets out, so there are no firewall changes.

New ports, all on loopback:
- probe ports 10820 (primary only) and 10821 (hy2 only), for health checks;
- a clash API on 127.0.0.1:9095 with a secret (`status`).

Files: `singbox_config.py` (generator), `install_proxy_v2.sh` (owner steps), `roxira-singbox.service`,
`roxira-singbox-test.service`. Secrets and the direct-suffix list live only in `/etc/roxira-proxy`
(root, group xray, 0640/0750), never in git. The real direct suffixes come from the owner at `prepare`.

Steps (owner, one at a time; each changing step accepts `--dry-run`):

| step | what |
|---|---|
| `describe` | read-only: the Xray shape, ports, egress tables |
| `prepare` | install sing-box 1.14.6 (sha256 pinned), write the direct suffixes, "paste now" the Hysteria2 JSON (hidden) |
| `test` | test instance on 10819/10818 side by side with Xray; endpoint codes and timings, each outbound alone, direct check |
| `switch` | final config on 10809/10808; Xray stopped and disabled (not deleted); verify; automatic rollback on failure |
| `rollback` | sing-box off, Xray back on |

Nothing is deleted: the Xray binary, `/etc/xray` and `xray.service` stay. Cleanup is a later owner decision.

Health for `CI_BOX_HEALTH` (#1555):
- `proxy=<now>` from `status` (the outbound the group uses now);
- `primary=ok|fail` and `hy2=ok|fail` from a generate_204 request through each probe port.
