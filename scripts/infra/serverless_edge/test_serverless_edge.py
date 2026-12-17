# SPDX-License-Identifier: Apache-2.0
"""Unit tests for scripts/infra/serverless_edge/*."""

from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import yaml

EDGE_DIR = Path(__file__).resolve().parent


@pytest.fixture(scope="module")
def proxy_mod() -> ModuleType:
    target = EDGE_DIR / "bootstrap_permissive_proxy_node.py"
    spec = importlib.util.spec_from_file_location("bootstrap_permissive_proxy_node", target)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _require_node() -> str:
    node_bin = shutil.which("node")
    if not node_bin:
        pytest.skip("node binary not available")
    return node_bin


def _run_worker_harness(js_body: str) -> dict[str, Any]:
    node_bin = _require_node()
    worker_uri = (EDGE_DIR / "cloudflare_ai_gateway_worker.js").resolve().as_uri()
    script = f"import worker, * as helpers from {json.dumps(worker_uri)};\n{js_body}\n"
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert proc.returncode == 0, f"node harness failed: {proc.stderr}\n{proc.stdout}"
    return json.loads(proc.stdout.strip())


def test_worker_js_syntax_valid() -> None:
    node_bin = _require_node()
    worker_path = EDGE_DIR / "cloudflare_ai_gateway_worker.js"
    proc = subprocess.run(
        [node_bin, "--check", str(worker_path)],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    src = worker_path.read_text(encoding="utf-8")
    assert "SPDX-License-Identifier: Apache-2.0" in src
    assert "console.log" not in src


def test_worker_js_fail_closed_auth_and_allowlist() -> None:
    res = _run_worker_harness(
        """
const out = {};
out.ctSame = helpers.constantTimeEqual("secret-val", "secret-val");
out.ctDiff = helpers.constantTimeEqual("secret-val", "secret-xal");
out.ctLen = helpers.constantTimeEqual("short", "much-longer-secret");
out.ctEmpty = helpers.constantTimeEqual("", "");

const rMissingEnv = await worker.fetch(
  new Request("https://edge.example.com/v1/chat", {
    headers: { "X-Roxira-Edge-Token": "abc", "X-Upstream-Host": "api.groq.com" },
  }),
  {}
);
out.missingEnvStatus = rMissingEnv.status;

const rBadTok = await worker.fetch(
  new Request("https://edge.example.com/v1/chat", {
    headers: { "X-Roxira-Edge-Token": "wrong", "X-Upstream-Host": "api.groq.com" },
  }),
  { ROXIRA_EDGE_TOKEN: "expected-edge-token" }
);
out.badTokStatus = rBadTok.status;

const rEvilHost = await worker.fetch(
  new Request("https://edge.example.com/v1/chat", {
    headers: {
      "X-Roxira-Edge-Token": "expected-edge-token",
      "X-Upstream-Host": "evil.example.net",
    },
  }),
  { ROXIRA_EDGE_TOKEN: "expected-edge-token" }
);
out.evilHostStatus = rEvilHost.status;

const rIpHost = await worker.fetch(
  new Request("https://edge.example.com/v1/chat", {
    headers: {
      "X-Roxira-Edge-Token": "expected-edge-token",
      "X-Upstream-Host": ["198", "51", "100", "10"].join("."),
    },
  }),
  { ROXIRA_EDGE_TOKEN: "expected-edge-token" }
);
out.ipHostStatus = rIpHost.status;

out.allowedHosts = helpers.ALLOWED_AI_HOSTS;
out.bifrostResolved = helpers.resolveUpstreamUrl(
  new Request("https://edge.example.com/v1/models", {
    headers: { "X-Upstream-Host": "bifrost.internal.example" },
  }),
  { BIFROST_UPSTREAM_HOST: "bifrost.internal.example" }
)?.toString();

console.log(JSON.stringify(out));
"""
    )
    assert res["ctSame"] is True
    assert res["ctDiff"] is False
    assert res["ctLen"] is False
    assert res["ctEmpty"] is False
    assert res["missingEnvStatus"] == 401
    assert res["badTokStatus"] == 401
    assert res["evilHostStatus"] == 403
    assert res["ipHostStatus"] == 403
    assert set(res["allowedHosts"]) == {
        "openrouter.ai",
        "generativelanguage.googleapis.com",
        "api.groq.com",
        "api.cerebras.ai",
        "api.mistral.ai",
    }
    assert res["bifrostResolved"] == "https://bifrost.internal.example/v1/models"


def test_worker_js_sse_streaming_passthrough_and_header_stripping() -> None:
    res = _run_worker_harness(
        """
let capturedInit = null;
let capturedUrl = null;
globalThis.fetch = async (url, init) => {
  capturedUrl = url;
  capturedInit = init;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: chunk1\\n\\n"));
      controller.enqueue(new TextEncoder().encode("data: [DONE]\\n\\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

const req = new Request("https://edge.example.com/openai/v1/chat/completions", {
  method: "POST",
  headers: {
    "X-Roxira-Edge-Token": "edge-tok",
    "X-Upstream-Host": "api.groq.com",
    "Authorization": "Bearer upstream-key",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ stream: true }),
});

const resp = await worker.fetch(req, { ROXIRA_EDGE_TOKEN: "edge-tok" });
const reader = resp.body.getReader();
const chunks = [];
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  chunks.push(new TextDecoder().decode(value));
}

console.log(JSON.stringify({
  status: resp.status,
  capturedUrl,
  strippedEdgeToken: capturedInit.headers.has("x-roxira-edge-token"),
  strippedUpstreamHost: capturedInit.headers.has("x-upstream-host"),
  keptAuth: capturedInit.headers.get("authorization"),
  cacheControl: resp.headers.get("cache-control"),
  xAccelBuffering: resp.headers.get("x-accel-buffering"),
  contentType: resp.headers.get("content-type"),
  chunks,
}));
"""
    )
    assert res["status"] == 200
    assert res["capturedUrl"] == "https://api.groq.com/openai/v1/chat/completions"
    assert res["strippedEdgeToken"] is False
    assert res["strippedUpstreamHost"] is False
    assert res["keptAuth"] == "Bearer upstream-key"
    assert "no-cache" in res["cacheControl"]
    assert res["xAccelBuffering"] == "no"
    assert "text/event-stream" in res["contentType"]
    assert res["chunks"] == ["data: chunk1\n\n", "data: [DONE]\n\n"]


def test_scaleway_bifrost_yaml_free_tier_and_apache2_pin() -> None:
    yaml_path = EDGE_DIR / "scaleway_bifrost_serverless.yaml"
    raw = yaml_path.read_text(encoding="utf-8")
    assert "SPDX-License-Identifier: Apache-2.0" in raw
    doc = yaml.safe_load(raw)
    assert doc["kind"] == "Container"
    spec = doc["spec"]
    assert spec["region"] in ("nl-ams", "fr-par")
    assert spec["image"] == "maximhq/bifrost:v2.9.1"
    assert spec["imageLicense"] == "Apache-2.0"
    assert spec["scaling"]["min_scale"] == 0
    assert spec["scaling"]["max_scale"] <= 2
    assert spec["resources"]["memory_limit"] <= 256
    assert spec["resources"]["cpu_limit"] <= 140


def test_permissive_proxy_dry_run_and_bundle_contents(
    proxy_mod: ModuleType,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    out_dir = tmp_path / "should-not-exist"
    rc = proxy_mod.main(["--domain", "edge.example.com", "--out-dir", str(out_dir)])
    assert rc == 0
    assert not out_dir.exists()
    summary = json.loads(capsys.readouterr().out)
    assert summary["dry_run"] is True
    assert summary["spdx_policy"] == "permissive-only"
    allowed_spdx = {"MIT", "Apache-2.0", "BSD-3-Clause"}
    assert {c["spdx_license"] for c in summary["components"]} <= allowed_spdx

    bundle = proxy_mod.render_bundle(domain="edge.example.com")
    files = bundle["files"]
    assert "etc/caddy/Caddyfile" in files
    assert "etc/hysteria/config.yaml" in files
    assert "etc/v2fly/config.json" in files
    assert "cloud-init.yaml" in files
    assert "lockdown-firewall-ssh.sh" in files

    fw = files["lockdown-firewall-ssh.sh"]
    assert "ufw allow 443/tcp" in fw
    assert "ufw allow 443/udp" in fw
    assert "ufw default deny incoming" in fw
    assert "PasswordAuthentication no" in fw
    assert "PubkeyAuthentication yes" in fw


@pytest.mark.parametrize(
    "bad_component",
    [
        "sing-box",
        "xray",
        "xray-core",
        "litellm",
        "new-api",
        "asterisk",
        "redis-8",
    ],
)
def test_permissive_proxy_rejects_copyleft_and_agpl_components(
    proxy_mod: ModuleType,
    bad_component: str,
) -> None:
    with pytest.raises(proxy_mod.LicensePolicyError):
        proxy_mod.render_bundle(domain="edge.example.com", components=[bad_component])


@pytest.mark.parametrize(
    "bad_license",
    ["GPL-3.0", "AGPL-3.0", "GPL-2.0-only", "SSPL-1.0", "MPL-2.0"],
)
def test_permissive_proxy_rejects_non_permissive_spdx(
    proxy_mod: ModuleType,
    bad_license: str,
) -> None:
    with pytest.raises(proxy_mod.LicensePolicyError):
        proxy_mod.validate_license_spdx(bad_license)


def test_permissive_proxy_execute_writes_files(proxy_mod: ModuleType, tmp_path: Path) -> None:
    out_dir = tmp_path / "rendered-bundle"
    rc = proxy_mod.main(["--domain", "edge.example.com", "--out-dir", str(out_dir), "--execute"])
    assert rc == 0
    assert (out_dir / "cloud-init.yaml").is_file()
    assert (out_dir / "etc/caddy/Caddyfile").is_file()
    assert (out_dir / "etc/hysteria/config.yaml").is_file()
    assert (out_dir / "etc/v2fly/config.json").is_file()
