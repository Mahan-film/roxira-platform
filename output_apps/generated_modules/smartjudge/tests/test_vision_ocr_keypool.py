"""Offline unit tests for SmartJudge KeyPool zai-vision OCR, fallback, and private_only lock."""
from __future__ import annotations

import asyncio
from typing import Any, List

import httpx
import pytest

from output_apps.generated_modules.smartjudge.documents import document_processor as dp

_KP_TOK = "aaaaaaaa"
_OR_TOK = "bbbbbbbb"


class _FakeResponse:
    def __init__(self, status_code: int, payload: dict[str, Any]):
        self.status_code = status_code
        self._payload = payload

    def json(self) -> dict[str, Any]:
        return self._payload


def _install_mock_httpx(monkeypatch, handler):
    calls: List[dict[str, Any]] = []

    class _FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url: str, headers: dict[str, str] | None = None, json: dict[str, Any] | None = None):
            calls.append({"url": url, "headers": headers or {}, "json": json or {}})
            return handler(url, headers or {}, json or {})

    monkeypatch.setattr(httpx, "AsyncClient", _FakeAsyncClient)
    return calls


def test_keypool_zai_vision_runs_first_when_configured(monkeypatch):
    monkeypatch.setenv("KEYPOOL_BASE_URL", "http://127.0.0.1:4000")
    monkeypatch.setenv("KEYPOOL_API_KEY", _KP_TOK)
    monkeypatch.setenv("OPENROUTER_API_KEY", _OR_TOK)
    monkeypatch.delenv("KEYPOOL_VISION_MODEL", raising=False)
    monkeypatch.delenv("SMARTJUDGE_OCR_PRIVATE_ONLY", raising=False)

    calls = _install_mock_httpx(
        monkeypatch,
        lambda url, _h, _j: _FakeResponse(
            200, {"choices": [{"message": {"content": "دادنامه شماره ۱۴۰۵/۱۲۳"}}]}
        ),
    )

    text, provider = asyncio.run(dp._vision_ocr_image_with_provider(b"\x89PNGfake"))
    assert text == "دادنامه شماره ۱۴۰۵/۱۲۳"
    assert provider == "keypool-vision (zai-vision)"
    assert len(calls) == 1
    assert calls[0]["url"] == "http://127.0.0.1:4000/v1/chat/completions"
    assert calls[0]["headers"]["Authorization"] == f"Bearer {_KP_TOK}"
    assert calls[0]["json"]["model"] == "zai-vision"


@pytest.mark.parametrize("status_code,body", [(429, {}), (503, {}), (200, {"choices": [{"message": {"content": "   "}}]})])
def test_keypool_failure_or_empty_falls_back_to_openrouter(monkeypatch, status_code, body):
    monkeypatch.setenv("KEYPOOL_BASE_URL", "http://127.0.0.1:4000/v1")
    monkeypatch.setenv("KEYPOOL_API_KEY", _KP_TOK)
    monkeypatch.setenv("OPENROUTER_API_KEY", _OR_TOK)
    monkeypatch.setenv("OPENROUTER_BASE_URL", "https://openrouter.example/api/v1")
    monkeypatch.delenv("SMARTJUDGE_OCR_PRIVATE_ONLY", raising=False)

    def _handler(url: str, _h, _j):
        if "127.0.0.1:4000" in url:
            return _FakeResponse(status_code, body)
        return _FakeResponse(200, {"choices": [{"message": {"content": "متن از مسیر OpenRouter"}}]})

    calls = _install_mock_httpx(monkeypatch, _handler)
    text, provider = asyncio.run(dp._vision_ocr_image_with_provider(b"\x89PNGfake"))
    assert text == "متن از مسیر OpenRouter"
    assert provider.startswith("openrouter-vision")
    assert len(calls) == 2
    assert calls[0]["url"] == "http://127.0.0.1:4000/v1/chat/completions"
    assert calls[1]["url"] == "https://openrouter.example/api/v1/chat/completions"
    assert calls[1]["headers"]["Authorization"] == f"Bearer {_OR_TOK}"


def test_private_only_parameter_bypasses_keypool_and_sends_zdr_deny(monkeypatch):
    monkeypatch.setenv("KEYPOOL_BASE_URL", "http://127.0.0.1:4000")
    monkeypatch.setenv("KEYPOOL_API_KEY", _KP_TOK)
    monkeypatch.setenv("OPENROUTER_API_KEY", _OR_TOK)
    monkeypatch.setenv("OPENROUTER_BASE_URL", "https://openrouter.example/api/v1")
    monkeypatch.delenv("SMARTJUDGE_OCR_PRIVATE_ONLY", raising=False)

    calls = _install_mock_httpx(
        monkeypatch,
        lambda url, _h, _j: _FakeResponse(
            200, {"choices": [{"message": {"content": "سند محرمانه"}}]}
        ),
    )

    text, provider = asyncio.run(dp._vision_ocr_image_with_provider(b"\x89PNGfake", private_only=True))
    assert text == "سند محرمانه"
    assert provider.startswith("openrouter-vision")
    assert len(calls) == 1
    assert "openrouter.example" in calls[0]["url"]
    assert calls[0]["json"].get("provider") == {"data_collection": "deny"}


def test_private_only_env_flag_bypasses_keypool(monkeypatch):
    monkeypatch.setenv("KEYPOOL_BASE_URL", "http://127.0.0.1:4000")
    monkeypatch.setenv("KEYPOOL_API_KEY", _KP_TOK)
    monkeypatch.setenv("OPENROUTER_API_KEY", _OR_TOK)
    monkeypatch.setenv("OPENROUTER_BASE_URL", "https://openrouter.example/api/v1")
    monkeypatch.setenv("SMARTJUDGE_OCR_PRIVATE_ONLY", "true")

    calls = _install_mock_httpx(
        monkeypatch,
        lambda url, _h, _j: _FakeResponse(
            200, {"choices": [{"message": {"content": "محرمانه از env"}}]}
        ),
    )

    text = asyncio.run(dp._vision_ocr_image(b"\x89PNGfake"))
    assert text == "محرمانه از env"
    assert len(calls) == 1
    assert "127.0.0.1:4000" not in calls[0]["url"]
    assert calls[0]["json"].get("provider") == {"data_collection": "deny"}
