# Smart Judge phone agent (edge)

Persian voice agent for the Smart Judge phone line. Runs on the edge box in Iran (WSL2 Ubuntu),
next to a local LiveKit stack, not on srv1.

```
caller ─ Sabanet SIP ─ Asterisk bridge :5062 ─ livekit-sip :5060 ─ LiveKit :7880 (room call-*)
                                                                        │
             agent: AudioStream 16 kHz ─ energy VAD ─ STT (Groq Whisper, via proxy)
                                                     └─ Smart Judge /chat/stream (direct, SSE, voice mode)
                                                          └─ sentence splitter ─ TTS (edge-tts sidecar, via proxy)
                                                               └─ 48 kHz PCM ─ AudioSource (10 ms frames)
```

- **Turn taking:** energy VAD with adaptive noise floor; barge-in after `BARGE_IN_MS` of caller speech
  flushes playback and aborts the in-flight STT/LLM/TTS turn.
- **Latency masking:** greeting, filler and error prompts are synthesized once and cached as PCM (`cache/`).
- **Brain:** `POST /api/v1/apps/judge/chat/stream` with `{message, is_voice_mode: true, history}`;
  the phone line authenticates with `X-Phone-Gateway-Key` (own daily cap, see PR #799).
- **Network rule:** LiveKit/SIP media and Smart Judge are always direct. Only foreign APIs (Groq, OpenAI,
  Microsoft TTS) go through `PROXY_URL`; the proxy is chosen per request in `src/http.ts`, never by env.
- **Lifecycle:** joins only rooms with a `sip_` participant; ends on caller hang-up, idle timeout or max
  duration (deletes the room so livekit-sip sends BYE); `MAX_CONCURRENT_CALLS` then a busy prompt.

## Run

```bash
python3 -m venv ../.venv && ../.venv/bin/pip install edge-tts
npm ci && npm run build
cp .env.example .env && chmod 600 .env       # keys come from SECRETS_ENV_FILE, never from git
sudo cp deploy/*.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo systemctl enable --now voice-ai-tts voice-ai-agent
journalctl -u voice-ai-agent -f -o cat
```

- **Legal vocabulary:** `src/legal-terms.ts` holds the STT prompt terms (most important last: per the Whisper docs only
  the end of a long prompt is used) and a small repair for misrecognitions from real calls; every rule has a test. `npm test` runs them.

- **Short phone answers:** the agent speaks at most `PHONE_MAX_SENTENCES` (3) sentences per answer and gives up with the
  error prompt when Smart Judge sends no sentence within `SMARTJUDGE_FIRST_SENTENCE_MS` (20 s). The server adds the same
  phone rules (prompt addendum, 160-token budget, fixed fallback when retrieval abstains) for the gateway identity only
  (`output_apps/generated_modules/smartjudge/phone_voice_policy.py`).
- **Spoken numbers:** the TTS sidecar turns digits, Jalali dates and article numbers into words for every engine
  (`persian_spoken_normaliser.py`, a byte-identical copy of the smartjudge one; `SPOKEN_NORMALISE=0` turns it off).
  `GET /health` on the sidecar shows `spoken_normaliser`, `local_tts_enabled` and `local_engine_ready`.
- **Line health check (one request of the gateway budget, run by hand, not from a timer):**
  `npm run build && node dist/phone-check.js ["question"] [--show]` sends a test utterance through the real config and code
  and prints OK/FAIL words only: gateway identity (VIP tier, no upsell), short plain answer, first-sentence time, sidecar health.

`npm run build && node dist/smoke.js "سؤال"` checks TTS → VAD → STT → Smart Judge → TTS without a call.
Unit files run as user `phone` from `/srv/data/phone/agent` on roxira-ci; see `deploy/README.md`.
Measured on 2026-11-13: Groq STT ~0.9 s, edge-tts 1.6–2.8 s per sentence, ~200 MB RSS.
