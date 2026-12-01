"""Tiny local TTS sidecar for the voice agent with local Persian Sherpa-ONNX & edge-tts fallback (T251).

POST /tts {"text", "voice", "rate", "pitch"} -> audio/mpeg or audio/wav. GET /health.
One long-lived process shared by all calls: no Python start-up per sentence.
When LOCAL_TTS_ENABLED=1, synthesizes via permissively licensed sherpa-onnx (Apache-2.0)
+ Piper voice (MIT), without GPL espeak-ng. Falls back cleanly to edge-tts.
Outbound traffic for edge-tts goes through the proxy (PROXY_URL); listens on 127.0.0.1 only.
"""

from __future__ import annotations

import asyncio
import os
import re
import sys
from typing import Optional

def _identity(t: str) -> str:
    return t


# The agent copy on the phone box has no repo tree, so the normaliser ships next to this file
# (persian_spoken_normaliser.py, identical to the smartjudge one; a test keeps them equal).
# Repo-tree imports stay as a fallback for development.
NORMALISER_LOADED = True
try:
    from persian_spoken_normaliser import normalize_persian_speech
except ImportError:
    try:
        from output_apps.generated_modules.smartjudge.persian_spoken_normaliser import normalize_persian_speech
    except ImportError:
        normalize_persian_speech = _identity
        NORMALISER_LOADED = False

import edge_tts
from aiohttp import web

PROXY = os.environ.get("PROXY_URL", "http://127.0.0.1:10808") or None
PORT = int(os.environ.get("EDGE_TTS_PORT", "5055"))
PITCH_RE = re.compile(r"^[+-]\d{1,2}Hz$")

LOCAL_TTS_ENABLED = os.environ.get("LOCAL_TTS_ENABLED", "0").lower() in ("1", "true", "yes")
# Numbers, Jalali dates and article numbers are spoken as words for every engine (edge-tts too), not only the local one.
SPOKEN_NORMALISE = os.environ.get("SPOKEN_NORMALISE", "1").lower() in ("1", "true", "yes")
SHERPA_TTS_MODEL = os.environ.get("SHERPA_TTS_MODEL", "/srv/data/phone/models/sherpa-fa/model.onnx")
SHERPA_TTS_TOKENS = os.environ.get("SHERPA_TTS_TOKENS", "/srv/data/phone/models/sherpa-fa/tokens.txt")
SHERPA_TTS_DATA_DIR = os.environ.get("SHERPA_TTS_DATA_DIR", "")


def spoken_text(raw_text: str) -> str:
    """Text as it should be read aloud: digits, dates and article numbers in words (see SPOKEN_NORMALISE)."""
    if not SPOKEN_NORMALISE:
        return raw_text
    try:
        return normalize_persian_speech(raw_text) or raw_text
    except Exception as exc:  # noqa: BLE001 - never lose a sentence to the normaliser
        print(f"[tts] normaliser error {type(exc).__name__}", flush=True)
        return raw_text


def pitch_of(body: dict) -> str:
    """edge-tts pitch such as "-2Hz"; anything else (or missing, from an older agent) is the default."""
    p = str(body.get("pitch") or "")
    return p if PITCH_RE.match(p) else "+0Hz"


FALLBACK_VOICE = {"fa-IR-DilaraNeural": "fa-IR-FaridNeural", "fa-IR-FaridNeural": "fa-IR-DilaraNeural"}


_SHERPA_ENGINE = None


def _sherpa_files_present() -> bool:
    try:
        import sherpa_onnx  # noqa: F401
    except ImportError:
        return False
    return os.path.exists(SHERPA_TTS_MODEL) and os.path.exists(SHERPA_TTS_TOKENS)


def synth_sherpa(text: str) -> Optional[bytes]:
    """Synthesize speech using local sherpa-onnx + Piper voice (Apache-2.0 / MIT)."""
    if not LOCAL_TTS_ENABLED:
        return None
    try:
        import sherpa_onnx
    except ImportError:
        return None

    if not (os.path.exists(SHERPA_TTS_MODEL) and os.path.exists(SHERPA_TTS_TOKENS)):
        return None

    try:
        global _SHERPA_ENGINE
        if _SHERPA_ENGINE is None:  # load the model once, not per sentence
            config = sherpa_onnx.OfflineTtsConfig(
                model=sherpa_onnx.OfflineTtsModelConfig(
                    vits=sherpa_onnx.OfflineTtsVitsModelConfig(
                        model=SHERPA_TTS_MODEL,
                        tokens=SHERPA_TTS_TOKENS,
                        data_dir=SHERPA_TTS_DATA_DIR,
                    )
                )
            )
            _SHERPA_ENGINE = sherpa_onnx.OfflineTts(config)
        audio = _SHERPA_ENGINE.generate(text)
        if not audio or len(audio.samples) == 0:
            return None

        import io
        import struct
        import wave

        int16_samples = [max(-32768, min(32767, int(s * 32767))) for s in audio.samples]
        raw_frames = struct.pack(f"<{len(int16_samples)}h", *int16_samples)

        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(audio.sample_rate)
            wf.writeframes(raw_frames)
        return buf.getvalue()
    except Exception as exc:  # noqa: BLE001
        print(f"[tts-sherpa] error: {exc}", flush=True)
        return None


async def synth(text: str, voice: str, rate: str, pitch: str = "+0Hz") -> bytes:
    buf = bytearray()
    async for chunk in edge_tts.Communicate(text, voice, rate=rate, pitch=pitch, proxy=PROXY).stream():
        if chunk["type"] == "audio":
            buf.extend(chunk["data"])
    return bytes(buf)


async def tts(request: web.Request) -> web.Response:
    body = await request.json()
    raw_text = str(body.get("text") or "").strip()[:1500]
    if not raw_text:
        return web.json_response({"error": "empty text"}, status=400)
    text = spoken_text(raw_text)

    # 1. Try local permissive sherpa-onnx voice if enabled and present
    if LOCAL_TTS_ENABLED:
        local_audio = synth_sherpa(text)
        if local_audio and len(local_audio) > 200:
            return web.Response(body=local_audio, content_type="audio/wav")

    # 2. Fall back to edge-tts
    voice = body.get("voice") or "fa-IR-DilaraNeural"
    rate = body.get("rate") or "+0%"
    for v in (voice, voice, FALLBACK_VOICE.get(voice, voice)):
        try:
            audio = await asyncio.wait_for(synth(text, v, rate, pitch_of(body)), timeout=15)
            if len(audio) > 200:
                return web.Response(body=audio, content_type="audio/mpeg")
        except Exception as exc:  # noqa: BLE001
            print(f"[tts] {v} {type(exc).__name__}: {exc}", flush=True)
    return web.json_response({"error": "tts failed"}, status=502)


async def tts_stream(request: web.Request) -> web.StreamResponse:
    """Streams audio as chunks are produced. Retries / voice fallback only before the first byte."""
    body = await request.json()
    raw_text = str(body.get("text") or "").strip()[:1500]
    if not raw_text:
        return web.json_response({"error": "empty text"}, status=400)
    text = spoken_text(raw_text)

    # 1. Local sherpa-onnx if enabled and present
    if LOCAL_TTS_ENABLED:
        local_audio = synth_sherpa(text)
        if local_audio and len(local_audio) > 200:
            resp = web.StreamResponse(headers={"Content-Type": "audio/wav"})
            await resp.prepare(request)
            chunk_size = 4096
            for i in range(0, len(local_audio), chunk_size):
                await resp.write(local_audio[i : i + chunk_size])
            await resp.write_eof()
            return resp

    # 2. edge-tts streaming fallback
    voice = body.get("voice") or "fa-IR-DilaraNeural"
    rate = body.get("rate") or "+0%"
    resp = web.StreamResponse(headers={"Content-Type": "audio/mpeg"})
    for v in (voice, voice, FALLBACK_VOICE.get(voice, voice)):
        sent = 0
        try:
            async with asyncio.timeout(20):
                async for chunk in edge_tts.Communicate(text, v, rate=rate, pitch=pitch_of(body), proxy=PROXY).stream():
                    if chunk["type"] == "audio" and chunk["data"]:
                        if not resp.prepared:
                            await resp.prepare(request)
                        await resp.write(chunk["data"])
                        sent += len(chunk["data"])
            if sent > 200:
                break
        except Exception as exc:  # noqa: BLE001
            print(f"[tts-stream] {v} {type(exc).__name__}: {exc} (sent {sent} B)", flush=True)
            if sent:
                break
    if resp.prepared:
        await resp.write_eof()
        return resp
    return web.json_response({"error": "tts failed"}, status=502)


async def health(_request: web.Request) -> web.Response:
    return web.json_response({
        "ok": True,
        "local_tts_enabled": LOCAL_TTS_ENABLED,
        "spoken_normaliser": bool(SPOKEN_NORMALISE and NORMALISER_LOADED),
        "local_engine_ready": bool(LOCAL_TTS_ENABLED and _sherpa_files_present()),
    })


app = web.Application(client_max_size=64 * 1024)
app.add_routes([web.post("/tts", tts), web.post("/tts/stream", tts_stream), web.get("/health", health)])

if __name__ == "__main__":
    web.run_app(app, host="127.0.0.1", port=PORT, print=None)
