"""Phone answer policy (server side): pure, offline checks that CI collects (stdlib only, no network, no keys).

The server wiring test is output_apps/generated_modules/smartjudge/tests/test_phone_voice_policy.py (needs the full app imports).
"""
import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SJ = ROOT / "output_apps" / "generated_modules" / "smartjudge"


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


import functools


@functools.lru_cache(maxsize=1)
def _policy():
    return _load("phone_voice_policy_under_test", SJ / "phone_voice_policy.py")


def test_policy_caps_sentences_and_strips_markup():
    policy = _policy()
    raw = "**نتیجه:** مهلت بیست روز است. ماده 10 [ماده 10] را ببینید.\n1. الف.\n- ب.\nجزئیات https://example.com هست."
    out = policy.shape_phone_reply(raw)
    assert "*" not in out and "[" not in out and "http" not in out and "- " not in out
    assert policy.limit_sentences(out, policy.PHONE_MAX_SENTENCES) == out
    assert policy.PHONE_MAX_SENTENCES == 3


def test_policy_abstain_fallback():
    policy = _policy()
    assert policy.phone_abstain_reply(None) == policy.PHONE_ABSTAIN_FALLBACK
    assert policy.phone_abstain_reply("x " * 400) == policy.PHONE_ABSTAIN_FALLBACK
    assert policy.phone_abstain_reply("پیدا نکردم. بیشتر بگویید.") == "پیدا نکردم. بیشتر بگویید."


def test_policy_abbreviation_dots_are_not_sentence_ends():
    policy = _policy()
    text = "طبق ماده 10 ق.م. مهلت بیست روز است. این مهلت از ابلاغ شروع می‌شود. برای مقیم خارج دو ماه است. چهارم."
    assert policy.limit_sentences(text, 3).endswith("برای مقیم خارج دو ماه است.")
