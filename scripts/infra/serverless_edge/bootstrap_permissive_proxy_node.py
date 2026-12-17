#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Secret-free Permissive Proxy Node Bundle Renderer (--dry-run default).

Generates a 100% Permissive-SPDX (MIT / Apache-2.0 / BSD-3-Clause) cloud-init
and systemd configuration bundle for a personal & CI-box edge proxy node:
  - Caddy + forwardproxy/NaiveProxy (Apache-2.0 / BSD-3-Clause)
  - Hysteria2 (MIT)
  - V2Fly WS-TLS (MIT)

Enforces automatic firewall lockdown (ufw 443/tcp and 443/udp only, SSH
key-only hardening) and rejects any non-permissive or copyleft/AGPL components.
Zero secrets, zero real tokens, zero WAN/LAN IPs in generated outputs.
"""

from __future__ import annotations

import argparse
import json
import re
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

ALLOWED_SPDX_LICENSES = frozenset({"MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC"})

# Strictly rejected non-permissive / copyleft packages (never emitted in bundles).
FORBIDDEN_COPYLEFT_NAMES = frozenset(
    {
        "sing-box",
        "singbox",
        "xray",
        "xray-core",
        "litellm",
        "new-api",
        "one-api",
        "asterisk",
        "redis-8",
        "redis8",
    }
)

FORBIDDEN_LICENSE_TOKENS = ("GPL", "AGPL", "LGPL", "SSPL", "MPL")

DOMAIN_RE = re.compile(r"^(?:<DOMAIN>|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$")


class LicensePolicyError(ValueError):
    """Raised when a requested component or license violates permissive-only SPDX policy."""


@dataclass(frozen=True)
class ProxyComponentSpec:
    name: str
    spdx_license: str
    transport: str
    listen_address: str


PERMISSIVE_COMPONENT_CATALOG: dict[str, ProxyComponentSpec] = {
    "caddy-naive": ProxyComponentSpec(
        name="caddy-naive",
        spdx_license="Apache-2.0",
        transport="https-forwardproxy-naive",
        listen_address="0.0.0.0:443",
    ),
    "hysteria2": ProxyComponentSpec(
        name="hysteria2",
        spdx_license="MIT",
        transport="quic-443-udp",
        listen_address="127.0.0.1:8443",
    ),
    "v2fly-wstls": ProxyComponentSpec(
        name="v2fly-wstls",
        spdx_license="MIT",
        transport="ws-tls-loopback",
        listen_address="127.0.0.1:10443",
    ),
}

DEFAULT_COMPONENTS = ("caddy-naive", "hysteria2", "v2fly-wstls")


def validate_license_spdx(spdx_license: str) -> str:
    """Validate that an SPDX identifier is strictly permissive."""
    cleaned = spdx_license.strip()
    upper = cleaned.upper()
    if any(tok in upper for tok in FORBIDDEN_LICENSE_TOKENS):
        raise LicensePolicyError(f"forbidden copyleft/network-copyleft license: {spdx_license!r}")
    if cleaned not in ALLOWED_SPDX_LICENSES:
        raise LicensePolicyError(
            f"license {spdx_license!r} is not in allowed permissive SPDX set "
            f"{sorted(ALLOWED_SPDX_LICENSES)}"
        )
    return cleaned


def validate_components(
    components: Sequence[str],
    custom_licenses: dict[str, str] | None = None,
) -> list[ProxyComponentSpec]:
    """Validate requested proxy components against permissive-only policy."""
    if not components:
        raise LicensePolicyError("at least one permissive component is required")
    specs: list[ProxyComponentSpec] = []
    seen: set[str] = set()
    for raw_name in components:
        name = raw_name.strip().lower()
        if not name:
            raise LicensePolicyError("empty component name is forbidden")
        if name in FORBIDDEN_COPYLEFT_NAMES or any(bad in name for bad in FORBIDDEN_COPYLEFT_NAMES):
            raise LicensePolicyError(f"forbidden non-permissive component rejected: {raw_name!r}")
        if custom_licenses and name in custom_licenses:
            validate_license_spdx(custom_licenses[name])
        if name not in PERMISSIVE_COMPONENT_CATALOG:
            raise LicensePolicyError(
                f"unknown or unapproved component {raw_name!r}; "
                f"allowed={sorted(PERMISSIVE_COMPONENT_CATALOG)}"
            )
        spec = PERMISSIVE_COMPONENT_CATALOG[name]
        validate_license_spdx(spec.spdx_license)
        if name not in seen:
            specs.append(spec)
            seen.add(name)
    return specs


def validate_domain(domain: str) -> str:
    cleaned = domain.strip().lower() if domain != "<DOMAIN>" else domain
    if not DOMAIN_RE.match(cleaned):
        raise ValueError(f"invalid domain or placeholder: {domain!r}")
    return cleaned


def render_caddyfile(domain: str) -> str:
    return (
        "# SPDX-License-Identifier: Apache-2.0\n"
        "# Caddy + forwardproxy/NaiveProxy (Apache-2.0 / BSD-3-Clause)\n"
        "{\n"
        "  order forward_proxy before file_server\n"
        "  admin 127.0.0.1:2019\n"
        "}\n\n"
        f":443, {domain} {{\n"
        "  tls <ACME_CONTACT_EMAIL>\n"
        "  forward_proxy {\n"
        "    basic_auth <PROXY_USERNAME> <PROXY_PASSWORD_PLACEHOLDER>\n"
        "    hide_ip\n"
        "    hide_via\n"
        "    probe_resistance\n"
        "  }\n"
        "  @wstls path /ws-edge\n"
        "  reverse_proxy @wstls 127.0.0.1:10443\n"
        "  respond /healthz 200\n"
        "  file_server {\n"
        "    root /var/www/edge-decoy\n"
        "  }\n"
        "}\n"
    )


def render_hysteria2_yaml(domain: str) -> str:
    return (
        "# SPDX-License-Identifier: MIT\n"
        "# Hysteria2 QUIC/UDP edge listener (MIT)\n"
        "listen: :443\n"
        "acme:\n"
        "  domains:\n"
        f"    - {domain}\n"
        "  email: <ACME_CONTACT_EMAIL>\n"
        "auth:\n"
        "  type: password\n"
        "  password: <HYSTERIA2_AUTH_PASSWORD_PLACEHOLDER>\n"
        "masquerade:\n"
        "  type: proxy\n"
        "  proxy:\n"
        "    url: https://127.0.0.1:443\n"
        "    rewriteHost: true\n"
        "bandwidth:\n"
        "  up: 100 mbps\n"
        "  down: 100 mbps\n"
    )


def render_v2fly_json() -> str:
    payload = {
        "_spdx_license": "MIT",
        "log": {"loglevel": "warning", "access": "none"},
        "inbounds": [
            {
                "listen": "127.0.0.1",
                "port": 10443,
                "protocol": "vmess",
                "settings": {"clients": [{"id": "<V2FLY_UUID_PLACEHOLDER>"}]},
                "streamSettings": {
                    "network": "ws",
                    "wsSettings": {"path": "/ws-edge"},
                },
            }
        ],
        "outbounds": [{"protocol": "freedom", "settings": {}}],
    }
    return json.dumps(payload, indent=2) + "\n"


def render_systemd_unit(service_name: str, exec_start: str, spdx_license: str) -> str:
    return (
        f"# SPDX-License-Identifier: {spdx_license}\n"
        "[Unit]\n"
        f"Description=Roxira Permissive Edge Service ({service_name})\n"
        "After=network-online.target\n"
        "Wants=network-online.target\n\n"
        "[Service]\n"
        "Type=simple\n"
        "User=roxira-edge\n"
        "Group=roxira-edge\n"
        f"ExecStart={exec_start}\n"
        "Restart=on-failure\n"
        "RestartSec=5s\n"
        "NoNewPrivileges=true\n"
        "PrivateTmp=true\n"
        "ProtectSystem=strict\n"
        "ProtectHome=true\n\n"
        "[Install]\n"
        "WantedBy=multi-user.target\n"
    )


def render_firewall_and_ssh_script() -> str:
    return (
        "#!/usr/bin/env bash\n"
        "# SPDX-License-Identifier: Apache-2.0\n"
        "# Automatic UFW lockdown (443/tcp+udp only) and SSH key-only hardening.\n"
        "set -euo pipefail\n\n"
        "cat >/etc/ssh/sshd_config.d/99-roxira-hardening.conf <<'EOF'\n"
        "PasswordAuthentication no\n"
        "KbdInteractiveAuthentication no\n"
        "ChallengeResponseAuthentication no\n"
        "PubkeyAuthentication yes\n"
        "PermitRootLogin prohibit-password\n"
        "EOF\n"
        "systemctl reload ssh || systemctl reload sshd || true\n\n"
        "ufw --force reset\n"
        "ufw default deny incoming\n"
        "ufw default allow outgoing\n"
        "ufw allow 443/tcp\n"
        "ufw allow 443/udp\n"
        "ufw --force enable\n"
        "ufw status verbose\n"
    )


def render_cloud_init(domain: str, specs: Sequence[ProxyComponentSpec]) -> str:
    names = [s.name for s in specs]
    lines = [
        "#cloud-config",
        "# SPDX-License-Identifier: Apache-2.0",
        f"# Permissive Proxy Node Bootstrap for {domain} ({', '.join(names)})",
        "package_update: true",
        "packages:",
        "  - ufw",
        "  - ca-certificates",
        "  - curl",
        "users:",
        "  - name: roxira-edge",
        "    system: true",
        "    shell: /usr/sbin/nologin",
        "    ssh_authorized_keys:",
        "      - <SSH_PUBLIC_KEY_PLACEHOLDER>",
        "ssh_pwauth: false",
        "write_files:",
        "  - path: /etc/ssh/sshd_config.d/99-roxira-hardening.conf",
        "    permissions: '0644'",
        "    content: |",
        "      PasswordAuthentication no",
        "      KbdInteractiveAuthentication no",
        "      ChallengeResponseAuthentication no",
        "      PubkeyAuthentication yes",
        "      PermitRootLogin prohibit-password",
        "runcmd:",
        "  - [ufw, --force, reset]",
        "  - [ufw, default, deny, incoming]",
        "  - [ufw, default, allow, outgoing]",
        "  - [ufw, allow, 443/tcp]",
        "  - [ufw, allow, 443/udp]",
        "  - [ufw, --force, enable]",
        "  - [systemctl, daemon-reload]",
    ]
    return "\n".join(lines) + "\n"


def render_bundle(
    *,
    domain: str = "<DOMAIN>",
    components: Sequence[str] = DEFAULT_COMPONENTS,
    custom_licenses: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Validate policy and render all secret-free bundle files in memory."""
    valid_domain = validate_domain(domain)
    specs = validate_components(components, custom_licenses=custom_licenses)
    spec_names = {s.name for s in specs}

    files: dict[str, str] = {
        "cloud-init.yaml": render_cloud_init(valid_domain, specs),
        "lockdown-firewall-ssh.sh": render_firewall_and_ssh_script(),
    }

    if "caddy-naive" in spec_names:
        files["etc/caddy/Caddyfile"] = render_caddyfile(valid_domain)
        files["etc/systemd/system/roxira-caddy-naive.service"] = render_systemd_unit(
            "caddy-naive",
            "/usr/local/bin/caddy run --config /etc/caddy/Caddyfile",
            "Apache-2.0",
        )
    if "hysteria2" in spec_names:
        files["etc/hysteria/config.yaml"] = render_hysteria2_yaml(valid_domain)
        files["etc/systemd/system/roxira-hysteria2.service"] = render_systemd_unit(
            "hysteria2",
            "/usr/local/bin/hysteria server -c /etc/hysteria/config.yaml",
            "MIT",
        )
    if "v2fly-wstls" in spec_names:
        files["etc/v2fly/config.json"] = render_v2fly_json()
        files["etc/systemd/system/roxira-v2fly-wstls.service"] = render_systemd_unit(
            "v2fly-wstls",
            "/usr/local/bin/v2ray run -c /etc/v2fly/config.json",
            "MIT",
        )

    return {
        "domain": valid_domain,
        "components": [asdict(s) for s in specs],
        "spdx_policy": "permissive-only",
        "files": files,
    }


def write_bundle(bundle: dict[str, Any], out_dir: Path) -> list[str]:
    written: list[str] = []
    base = Path(out_dir).resolve()
    for rel_path, content in sorted(bundle["files"].items()):
        target = (base / rel_path).resolve()
        if not target.is_relative_to(base):
            raise LicensePolicyError(f"path traversal refused: {rel_path!r}")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        written.append(str(target))
    return written


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument(
        "--domain",
        default="<DOMAIN>",
        help="Edge proxy domain or <DOMAIN> placeholder",
    )
    ap.add_argument(
        "--out-dir",
        default="build/permissive-proxy-bundle",
        help="Output directory when --execute is set",
    )
    ap.add_argument(
        "--components",
        default=",".join(DEFAULT_COMPONENTS),
        help="Comma-separated list of permissive components",
    )
    ap.add_argument(
        "--execute",
        action="store_true",
        help="Write rendered files to --out-dir (default is --dry-run)",
    )
    ap.add_argument(
        "--dry-run",
        action="store_true",
        default=True,
        help="Render in memory only (default)",
    )
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    dry_run = not args.execute
    comps = [c.strip() for c in args.components.split(",") if c.strip()]
    bundle = render_bundle(domain=args.domain, components=comps)
    written: list[str] = []
    if not dry_run:
        written = write_bundle(bundle, Path(args.out_dir))
    summary = {
        "dry_run": dry_run,
        "domain": bundle["domain"],
        "spdx_policy": bundle["spdx_policy"],
        "components": bundle["components"],
        "file_paths": sorted(bundle["files"].keys()),
        "written_paths": written,
    }
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
