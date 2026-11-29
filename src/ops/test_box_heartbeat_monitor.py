"""Offline fake-clock tests for srv1 box-heartbeat watchdog (WAVE 41 2a) and notify wiring."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
MON_DIR = ROOT / "scripts/ops/monitor"


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeClock:
    def __init__(self, start: float) -> None:
        self.t = float(start)

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


class FakeTelegramHTTP:
    def __init__(self) -> None:
        self.messages: list[str] = []

    def __call__(self, url: str, payload: dict, timeout: float = 10.0) -> dict:
        self.messages.append(payload["text"])
        return {"ok": True}


@pytest.fixture()
def monitor_env(monkeypatch, tmp_path):
    bh = _load("_mon_bh_test", MON_DIR / "box_heartbeat.py")
    sc = _load("_mon_sc_test", MON_DIR / "synthetic_check.py")
    notify_mod = sc.mc._notify_module()
    assert notify_mod is not False

    http = FakeTelegramHTTP()
    monkeypatch.setenv("NOTIFY_BOT_TOKEN", "tok")
    monkeypatch.setenv("NOTIFY_CHAT_ID", "555")
    monkeypatch.setenv("NOTIFY_ENV_FILE", str(tmp_path / "absent.env"))
    monkeypatch.setenv("NOTIFY_QUEUE_DB", str(tmp_path / "notify_queue.db"))
    monkeypatch.setenv("MONITOR_SILENCE_FILE", str(tmp_path / "no_silence"))
    monkeypatch.setattr(notify_mod, "http_post", http)
    return bh, sc, notify_mod, http, tmp_path


def test_box_heartbeat_age_threshold_and_unavailable_skip(monitor_env):
    bh, _, _, _, _ = monitor_env
    hb_epoch = 1_800_000_000
    raw = f"{hb_epoch} 1 1"

    ok, detail = bh.check_box_heartbeat(now=hb_epoch + 29 * 60, fetch=lambda _r: raw)
    assert ok is True and "fresh" in detail

    ok, _ = bh.check_box_heartbeat(now=hb_epoch + 30 * 60, fetch=lambda _r: raw)
    assert ok is True

    ok, detail = bh.check_box_heartbeat(now=hb_epoch + 31 * 60, fetch=lambda _r: raw)
    assert ok is False and "stale for 31.0m" in detail

    assert bh.check_box_heartbeat(now=hb_epoch + 4000, fetch=lambda _r: None) is None
    assert bh.check_box_heartbeat(now=hb_epoch + 4000, fetch=lambda _r: "not-a-timestamp") is None


def test_synthetic_check_fake_clock_alerts_over_30m_cooldown_and_recovery(monitor_env, monkeypatch):
    _, sc, notify_mod, http, tmp_path = monitor_env
    hb_epoch = 1_800_000_000
    clock = FakeClock(hb_epoch + 20 * 60)  # +20m: < 30m -> ok
    raw_ref = {"value": f"{hb_epoch} 1 1"}

    monkeypatch.setenv("MONITOR_DOMAINS", "roxira.ir")
    monkeypatch.delenv("MONITOR_PATHS", raising=False)
    monkeypatch.setenv("MONITOR_CHECK_BOX_HEARTBEAT", "1")
    monkeypatch.setattr(sc, "check_site", lambda d: (True, f"200 {d}"))
    monkeypatch.setattr(sc, "check_cert", lambda d, w: (True, "90 days left"))
    monkeypatch.setattr(sc, "check_health", lambda b: (True, "200"))
    monkeypatch.setattr(sc, "chat_due", lambda *a: False)
    monkeypatch.setattr(sc, "whois_due", lambda *a: False)
    monkeypatch.setattr(sc.box_heartbeat, "fetch_heartbeat_var", lambda _repo: raw_ref["value"])

    state = str(tmp_path / "monitor_state.json")

    # 1. At +20m (< 30m): healthy, zero Telegram alerts.
    assert sc.main(["--state", state], clock=clock) == 0
    assert http.messages == []

    # 2. At +35m (> 30m): immediate urgent Telegram sent via notify.py.
    clock.advance(15 * 60)
    assert sc.main(["--state", state], clock=clock) == 1
    assert len(http.messages) == 1
    assert "URGENT down:box-heartbeat:" in http.messages[0]
    assert "stale for 35.0m" in http.messages[0]

    # 3. At +45m: still failing, inside notify.py 1h cooldown -> no spam.
    clock.advance(10 * 60)
    assert sc.main(["--state", state], clock=clock) == 1
    assert len(http.messages) == 1

    # 4. Box recovers with a fresh heartbeat at clock - 60s -> RECOVERED Telegram notice + open_failures cleared.
    clock.advance(5 * 60)
    raw_ref["value"] = f"{int(clock()) - 60} 2 2"
    assert sc.main(["--state", state], clock=clock) == 0
    assert len(http.messages) == 2
    assert http.messages[1].startswith("RECOVERED box-heartbeat:")
    con = notify_mod._db(str(tmp_path / "notify_queue.db"))
    assert con.execute("SELECT key FROM open_failures WHERE key='box-heartbeat'").fetchall() == []
    con.close()
