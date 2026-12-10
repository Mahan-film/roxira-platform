"""Phone TTS sidecar: spoken numbers and health wiring. Offline; edge_tts and aiohttp are stubbed (not installed in CI)."""
import importlib.util
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SJ = ROOT / "output_apps" / "generated_modules" / "smartjudge"
AGENT = ROOT / "services" / "voice_phone_agent"



def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_phone_copy_of_normaliser_equals_the_server_one():
    # tts_server.py runs from the agent dir on the phone box, which has no repo tree
    assert (AGENT / "persian_spoken_normaliser.py").read_bytes() == (SJ / "persian_spoken_normaliser.py").read_bytes()


def _load_tts_server(monkeypatch, **env):
    """tts_server.py with edge_tts and aiohttp stubbed (not installed in CI)."""
    edge = types.ModuleType("edge_tts")
    aio = types.ModuleType("aiohttp")
    aio.web = types.SimpleNamespace(
        Request=object, Response=object, StreamResponse=object, Application=lambda **k: types.SimpleNamespace(add_routes=lambda r: None),
        post=lambda *a, **k: None, get=lambda *a, **k: None, json_response=lambda d, **k: d,
    )
    monkeypatch.setitem(sys.modules, "edge_tts", edge)
    monkeypatch.setitem(sys.modules, "aiohttp", aio)
    monkeypatch.syspath_prepend(str(AGENT))
    monkeypatch.delitem(sys.modules, "persian_spoken_normaliser", raising=False)
    for k in ("SPOKEN_NORMALISE", "LOCAL_TTS_ENABLED"):
        monkeypatch.delenv(k, raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    return _load("tts_server_under_test", AGENT / "tts_server.py")


def test_sidecar_speaks_numbers_for_edge_tts_too(monkeypatch):
    mod = _load_tts_server(monkeypatch)
    assert mod.NORMALISER_LOADED is True
    out = mod.spoken_text("طبق ماده 10 مهلت 20 روز است.")
    assert "10" not in out and "20" not in out and "ده" in out and "بیست" in out


def test_sidecar_normaliser_can_be_switched_off(monkeypatch):
    mod = _load_tts_server(monkeypatch, SPOKEN_NORMALISE="0")
    assert mod.spoken_text("ماده 10") == "ماده 10"


def test_sidecar_health_reports_normaliser_and_local_engine(monkeypatch):
    import asyncio

    mod = _load_tts_server(monkeypatch)
    body = asyncio.run(mod.health(None))
    assert body["spoken_normaliser"] is True
    assert body["local_tts_enabled"] is False and body["local_engine_ready"] is False
